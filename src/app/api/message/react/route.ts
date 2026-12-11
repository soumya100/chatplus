import { conversationPolicyKey, PLAINTEXT_POLICY_ERROR } from "@/lib/e2ee/conversation-policy"
import { authOptions } from "@/lib/auth"
import { getDirectChatAuthorization, directChatAuthorizationCurrent, getGroupMutationAuthorization, groupMutationAuthorizationCurrent } from "@/lib/chat-access"
import { db } from "@/lib/db"
import { pusherServer } from "@/lib/pusher"
import { toPusherKey } from "@/lib/utils"
import { getServerSession } from "next-auth"
import { z } from "zod"

const reactValidator = z.object({
    messageId: z.string().min(1),
    chatId: z.string().min(1),
    emoji: z.string().min(1).max(8)
})

// Find, validate, toggle and replace the exact sorted-set member in one Redis
// operation. A concurrent reaction can no longer overwrite another user's
// update, and the ownership/deleted-message checks cannot be raced.
const atomicReact = `
if redis.call("EXISTS", KEYS[2]) == 1 then return cjson.encode({error = "PLAINTEXT_POLICY_BLOCKED"}) end
-- chatplus-direct-mutation-access-v1
-- For direct conversations the server appends exactly five explicit keys:
-- reciprocal friendship sets, generation, and both account records.
-- chatplus-group-mutation-access-v1
-- Group authorization uses three explicit keys, distinct from the direct
-- friendship contract below. The server supplies mode and verified email.
if #KEYS==5 then
  local actor,groupId,mode,email=ARGV[4],ARGV[5],ARGV[6],ARGV[7]
  local okG,group=pcall(cjson.decode,redis.call("GET",KEYS[3]) or "")
  local okA,account=pcall(cjson.decode,redis.call("GET",KEYS[5]) or "")
  if not actor or actor=="" or not groupId or not okG or type(group)~="table" or group.id~=groupId or not okA or type(account)~="table" or account.id~=actor or (account.suspendedAt~=nil and account.suspendedAt~=cjson.null) then return cjson.encode({error = "Forbidden"}) end
  local generation=group.membershipGeneration
  if generation==nil then generation=0 end
  if type(generation)~="number" or generation<0 or generation>9007199254740991 or generation%1~=0 or generation~=tonumber(ARGV[8] or "0") then return cjson.encode({error = "Forbidden"}) end
  if mode=="member" then
    if redis.call("SISMEMBER",KEYS[4],actor)~=1 then return cjson.encode({error = "Forbidden"}) end
  elseif mode=="moderator" then
    if not email or email=="" or account.email~=email then return cjson.encode({error = "Forbidden"}) end
  else return cjson.encode({error = "Forbidden"}) end
elseif #KEYS>2 then
  if #KEYS~=7 then return cjson.encode({error = "Forbidden"}) end
  local actor,peer,generation=ARGV[4],ARGV[5],ARGV[6]
  if not actor or not peer or actor==peer or not generation then return cjson.encode({error = "Forbidden"}) end
  if redis.call("SISMEMBER",KEYS[3],peer)~=1 or redis.call("SISMEMBER",KEYS[4],actor)~=1 then return cjson.encode({error = "Forbidden"}) end
  if (redis.call("GET",KEYS[5]) or "")~=generation then return cjson.encode({error = "Forbidden"}) end
  local okA,accountA=pcall(cjson.decode,redis.call("GET",KEYS[6]) or "")
  local okB,accountB=pcall(cjson.decode,redis.call("GET",KEYS[7]) or "")
  if not okA or not okB or type(accountA)~="table" or type(accountB)~="table" or accountA.id~=actor or accountB.id~=peer or (accountA.suspendedAt~=nil and accountA.suspendedAt~=cjson.null) or (accountB.suspendedAt~=nil and accountB.suspendedAt~=cjson.null) then return cjson.encode({error = "Forbidden"}) end
end
local rows = redis.call("ZRANGE", KEYS[1], 0, -1)
for _, raw in ipairs(rows) do
  local ok, message = pcall(cjson.decode, raw)
  if ok and message.id == ARGV[1] then
    if message.senderId == "system" or message.isDeleted then
      return cjson.encode({error = "Message cannot be reacted to"})
    end
    local reactions = message.reactions or {}
    local users = reactions[ARGV[2]] or cjson.decode("[]")
    local found = false
    local nextUsers = {}
    for _, id in ipairs(users) do
      if id == ARGV[3] then found = true else table.insert(nextUsers, id) end
    end
    if not found then table.insert(nextUsers, ARGV[3]) end
    if #nextUsers == 0 then reactions[ARGV[2]] = nil else reactions[ARGV[2]] = nextUsers end
    message.reactions = reactions
    local updated = cjson.encode(message)
    redis.call("ZREM", KEYS[1], raw)
    redis.call("ZADD", KEYS[1], tonumber(message.timestamp), updated)
    return cjson.encode({message = message, reactions = reactions})
  end
end
return cjson.encode({error = "Message not found"})
`

function decodeResult(value: unknown): any {
    return typeof value === "string" ? JSON.parse(value) : value
}

export async function POST(req: Request) {
    try {
        const session = await getServerSession(authOptions)
        const userId = session?.user?.id
        if (!userId || session.user.mfaPending) return new Response("Unauthorized", { status: 401 })

        const parsed = reactValidator.safeParse(await req.json())
        if (!parsed.success) return new Response("Invalid request payload", { status: 422 })
        const { messageId, chatId, emoji } = parsed.data

        const isGroup=chatId.startsWith("group--")
        const direct=isGroup?null:await getDirectChatAuthorization(db,chatId,userId)
        const group=isGroup?await getGroupMutationAuthorization(db,chatId,userId,true):null
        if(isGroup?!group:!direct)return new Response("Forbidden",{status:403})
        const authorizationKeys=direct?.keys||group?.keys||[]
        const authorizationArgs=direct?[direct.actor,direct.peer,direct.generation]:group?[group.actor,group.groupId,group.mode,group.moderatorEmail,String(group.generation)]:[]

        const rawResult = await db.eval(atomicReact, [`chat:${chatId}:messages`, conversationPolicyKey(chatId), ...authorizationKeys], [messageId, emoji, userId, ...authorizationArgs])
        const result = decodeResult(rawResult)
        if (result?.error) {
            if (result.error === "PLAINTEXT_POLICY_BLOCKED") return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
            const status = result.error === "Message not found" ? 404 : result.error === "Forbidden" ? 403 : 400
            return new Response(result.error, { status })
        }

        if (await db.exists(conversationPolicyKey(chatId))) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
        if(direct&&!(await directChatAuthorizationCurrent(db,chatId,direct)))return new Response("Forbidden",{status:403})
        if(group&&!(await groupMutationAuthorizationCurrent(db,chatId,group)))return new Response("Forbidden",{status:403})
        if(await db.exists(conversationPolicyKey(chatId)))return new Response(PLAINTEXT_POLICY_ERROR,{status:409})
        await Promise.allSettled([
            pusherServer.trigger(
                toPusherKey(`private-chat:${chatId}`),
                "message_reacted",
                { messageId, reactions: result.reactions }
            )
        ])
        if(direct&&!(await directChatAuthorizationCurrent(db,chatId,direct)))return new Response("Forbidden",{status:403})
        if(group&&!(await groupMutationAuthorizationCurrent(db,chatId,group)))return new Response("Forbidden",{status:403})
        if(await db.exists(conversationPolicyKey(chatId)))return new Response(PLAINTEXT_POLICY_ERROR,{status:409})
        return Response.json({ reactions: result.reactions })
    } catch (error) {
        console.error("[message/react] Failed:", error)
        return new Response("Internal server error", { status: 500 })
    }
}
