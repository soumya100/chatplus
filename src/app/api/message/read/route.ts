import { conversationPolicyKey, PLAINTEXT_POLICY_ERROR } from "@/lib/e2ee/conversation-policy"
import { authOptions } from "@/lib/auth"
import { getDirectChatAuthorization, directChatAuthorizationCurrent, getGroupMutationAuthorization, groupMutationAuthorizationCurrent } from "@/lib/chat-access"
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
-- chatplus-group-mutation-access-v1
-- Group authorization uses three explicit keys, distinct from the direct
-- friendship contract below. The server supplies mode and verified email.
if #KEYS==5 then
  local actor,groupId,mode,email=ARGV[2],ARGV[3],ARGV[4],ARGV[5]
  local okG,group=pcall(cjson.decode,redis.call("GET",KEYS[3]) or "")
  local okA,account=pcall(cjson.decode,redis.call("GET",KEYS[5]) or "")
  if not actor or actor=="" or not groupId or not okG or type(group)~="table" or group.id~=groupId or not okA or type(account)~="table" or account.id~=actor or (account.suspendedAt~=nil and account.suspendedAt~=cjson.null) then return -1 end
  local generation=group.membershipGeneration
  if generation==nil then generation=0 end
  if type(generation)~="number" or generation<0 or generation>9007199254740991 or generation%1~=0 or generation~=tonumber(ARGV[6] or "0") then return -1 end
  if mode=="member" then
    if redis.call("SISMEMBER",KEYS[4],actor)~=1 then return -1 end
  elseif mode=="moderator" then
    if not email or email=="" or account.email~=email then return -1 end
  else return -1 end
elseif #KEYS>2 then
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
        const group=isGroup?await getGroupMutationAuthorization(db,chatId,session.user.id,true):null
        if(isGroup?!group:!direct)return new Response("Forbidden",{status:403})
        const authorizationKeys=direct?.keys||group?.keys||[]
        const authorizationArgs=direct?[direct.actor,direct.peer,direct.generation]:group?[group.actor,group.groupId,group.mode,group.moderatorEmail,String(group.generation)]:[]
        const cleared = await db.eval(atomicLegacyRead, [`user:${session.user.id}:unread`, conversationPolicyKey(chatId), ...authorizationKeys], [chatId, ...authorizationArgs])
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
        if(group&&!(await groupMutationAuthorizationCurrent(db,chatId,group)))return new Response("Forbidden",{status:403})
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
