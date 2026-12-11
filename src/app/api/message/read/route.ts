import { conversationPolicyKey, PLAINTEXT_POLICY_ERROR } from "@/lib/e2ee/conversation-policy"
import { authOptions } from "@/lib/auth"
import { hasCurrentChatAccess, getDirectChatAuthorization, directChatAuthorizationCurrent } from "@/lib/chat-access"
import { db } from "@/lib/db"
import { groupPreferencesKey, groupPreferencesOrDefault } from "@/lib/group-preferences"
import { pusherServer } from "@/lib/pusher"
import { toPusherKey } from "@/lib/utils"
import { getServerSession } from "next-auth"
import { z } from "zod"

const readPayloadValidator = z.object({
    chatId: z.string().min(1).max(256)
})

const atomicLegacyRead = `
-- chatplus-legacy-read-v1
if redis.call("EXISTS", KEYS[2]) == 1 then return 0 end
-- chatplus-direct-mutation-access-v1
-- For direct conversations the server appends exactly five explicit keys:
-- reciprocal friendship sets, generation, and both account records.
if #KEYS>2 then
  if #KEYS~=7 then return -1 end
  local actor,peer,generation=ARGV[2],ARGV[3],ARGV[4]
  if not actor or not peer or actor==peer or not generation then return -1 end
  if redis.call("SISMEMBER",KEYS[3],peer)~=1 or redis.call("SISMEMBER",KEYS[4],actor)~=1 then return -1 end
  if (redis.call("GET",KEYS[5]) or "")~=generation then return -1 end
  local okA,accountA=pcall(cjson.decode,redis.call("GET",KEYS[6]) or "")
  local okB,accountB=pcall(cjson.decode,redis.call("GET",KEYS[7]) or "")
  if not okA or not okB or type(accountA)~="table" or type(accountB)~="table" or accountA.id~=actor or accountB.id~=peer or (accountA.suspendedAt~=nil and accountA.suspendedAt~=cjson.null) or (accountB.suspendedAt~=nil and accountB.suspendedAt~=cjson.null) then return -1 end
end
redis.call("HDEL", KEYS[1], ARGV[1])
return 1
`

export async function POST(req: Request) {
    try {
        const session = await getServerSession(authOptions)
        if (!session?.user?.id || session.user.mfaPending) {
            return new Response('Unauthorized', { status: 401 })
        }

        let body: unknown
        try {
            body = await req.json()
        } catch {
            return new Response('Invalid request payload', { status: 400 })
        }
        const { chatId } = readPayloadValidator.parse(body)

        const isGroup=chatId.startsWith("group--")
        const direct=isGroup?null:await getDirectChatAuthorization(db,chatId,session.user.id)
        if(isGroup?(!(await hasCurrentChatAccess(db,chatId,session.user.id))):!direct)return new Response("Forbidden",{status:403})
        const directKeys=direct?.keys||[]
        const directArgs=direct?[direct.actor,direct.peer,direct.generation]:[]
        const cleared = await db.eval(atomicLegacyRead, [`user:${session.user.id}:unread`, conversationPolicyKey(chatId), ...directKeys], [chatId, ...directArgs])
        if(Number(cleared)===-1)return new Response("Forbidden",{status:403})
        if (Number(cleared) !== 1) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })

        // A group read receipt is visible only when the reader has opted in.
        if (chatId.startsWith('group--')) {
            const groupId = chatId.slice('group--'.length)
            const rawPreferences = await db.get(groupPreferencesKey(session.user.id, groupId))
            const preferences = groupPreferencesOrDefault(rawPreferences)
            if (preferences.showReadReceipts === false) return new Response('OK')
        }

        // Clearing unread state is the durable operation. Realtime read-receipt
        // delivery is best-effort: a Pusher outage must not make a successful
        // read appear to have failed and encourage unsafe client retries.
        if (await db.exists(conversationPolicyKey(chatId))) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
        if(direct&&!(await directChatAuthorizationCurrent(db,chatId,direct)))return new Response("Forbidden",{status:403})
        if(await db.exists(conversationPolicyKey(chatId)))return new Response(PLAINTEXT_POLICY_ERROR,{status:409})
        const broadcast = await Promise.allSettled([
            pusherServer.trigger(toPusherKey(`private-chat:${chatId}`), 'messages_seen', {
                readerId: session.user.id,
                seenAt: Date.now()
            })
        ])
        if (broadcast[0].status === "rejected") {
            console.error("[message/read] Read receipt broadcast failed:", broadcast[0].reason)
        }

        return new Response('OK')
    } catch (error) {
        if (error instanceof z.ZodError) {
            return new Response('Invalid request payload', { status: 422 })
        }
        return new Response('Internal server error', { status: 500 })
    }
}
