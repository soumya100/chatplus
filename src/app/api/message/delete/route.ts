import { conversationPolicyKey, PLAINTEXT_POLICY_ERROR } from "@/lib/e2ee/conversation-policy"
import { authOptions } from "@/lib/auth"
import { hasCurrentChatAccess, getDirectChatAuthorization, directChatAuthorizationCurrent } from "@/lib/chat-access"
import { db } from "@/lib/db"
import { pusherServer } from "@/lib/pusher"
import { toPusherKey } from "@/lib/utils"
import { getServerSession } from "next-auth"
import { isLegacyBlobUrl, legacyMediaStateKey } from "@/lib/legacy-media-state"
import { processLegacyCleanupJob } from "@/lib/legacy-media-cleanup"
import { z } from "zod"

const deleteValidator = z.object({
    messageId: z.string().min(1),
    chatId: z.string().min(1)
})

const atomicDelete = `
if redis.call("EXISTS", KEYS[3]) == 1 then return cjson.encode({error = "PLAINTEXT_POLICY_BLOCKED"}) end
-- chatplus-direct-mutation-access-v1
-- For direct conversations the server appends exactly five explicit keys:
-- reciprocal friendship sets, generation, and both account records.
if #KEYS>4 then
  if #KEYS~=9 then return cjson.encode({error = "Forbidden"}) end
  local actor,peer,generation=ARGV[7],ARGV[8],ARGV[9]
  if not actor or not peer or actor==peer or not generation then return cjson.encode({error = "Forbidden"}) end
  if redis.call("SISMEMBER",KEYS[5],peer)~=1 or redis.call("SISMEMBER",KEYS[6],actor)~=1 then return cjson.encode({error = "Forbidden"}) end
  if (redis.call("GET",KEYS[7]) or "")~=generation then return cjson.encode({error = "Forbidden"}) end
  local okA,accountA=pcall(cjson.decode,redis.call("GET",KEYS[8]) or "")
  local okB,accountB=pcall(cjson.decode,redis.call("GET",KEYS[9]) or "")
  if not okA or not okB or type(accountA)~="table" or type(accountB)~="table" or accountA.id~=actor or accountB.id~=peer or (accountA.suspendedAt~=nil and accountA.suspendedAt~=cjson.null) or (accountB.suspendedAt~=nil and accountB.suspendedAt~=cjson.null) then return cjson.encode({error = "Forbidden"}) end
end
local rows = redis.call("ZRANGE", KEYS[1], 0, -1)
for _, raw in ipairs(rows) do
  local ok, message = pcall(cjson.decode, raw)
  if ok and message.id == ARGV[1] then
    if message.senderId == "system" or message.isDeleted then
      return cjson.encode({error = "Message cannot be deleted"})
    end
    if message.senderId ~= ARGV[2] and ARGV[4] ~= "true" then
      return cjson.encode({error = "Forbidden"})
    end
    if (message.mediaUrl or "")~=(ARGV[5] or "") then return cjson.encode({error="MEDIA_CHANGED"}) end
    local cleanupRecord = nil
    if message.mediaUrl and string.match(message.mediaUrl, "^https://[A-Za-z0-9][A-Za-z0-9%-]*%.public%.blob%.vercel%-storage%.com/") then
      if KEYS[4] and ARGV[5]~="" then redis.call("SREM",KEYS[4]..":refs",KEYS[1].."|"..message.id) end
      cleanupRecord = cjson.encode({url = message.mediaUrl, chatKey = ARGV[6] or KEYS[1], queuedAt = tonumber(ARGV[3])})
      redis.call("ZADD", KEYS[2], tonumber(ARGV[3]), cleanupRecord)
    end
    message.text = "This message was deleted"
    message.isDeleted = true
    message.mediaUrl = nil
    message.mediaType = nil
    message.fileName = nil
    message.fileSize = nil
    message.duration = nil
    message.senderImg = nil
    local updated = cjson.encode(message)
    redis.call("ZREM", KEYS[1], raw)
    redis.call("ZADD", KEYS[1], tonumber(message.timestamp), updated)
    return cjson.encode({message = message, cleanupRecord = cleanupRecord})
  end
end
return cjson.encode({error = "Message not found"})
`

function decodeResult(value: unknown): any {
    return typeof value === "string" ? JSON.parse(value) : value
}

async function findMessage(chatId: string, messageId: string): Promise<Message | null> {
    const rows = await db.zrange(`chat:${chatId}:messages`, 0, -1) as unknown[]
    for (const row of rows) {
        try {
            const message = (typeof row === "string" ? JSON.parse(row) : row) as Message
            if (message.id === messageId) return message
        } catch {
            // Ignore malformed legacy rows and continue looking.
        }
    }
    return null
}

export async function POST(req: Request) {
    try {
        const session = await getServerSession(authOptions)
        const userId = session?.user?.id
        if (!userId || session.user.mfaPending) return new Response("Unauthorized", { status: 401 })

        const parsed = deleteValidator.safeParse(await req.json())
        if (!parsed.success) return new Response("Invalid request payload", { status: 422 })
        const { messageId, chatId } = parsed.data
        const canModerateGroupMessages = Boolean(session.user.isSuperAdmin) && chatId.startsWith("group--")

        const isGroup=chatId.startsWith("group--")
        const direct=isGroup?null:await getDirectChatAuthorization(db,chatId,userId)
        if(isGroup?(!canModerateGroupMessages&&!(await hasCurrentChatAccess(db,chatId,userId))):!direct)return new Response("Forbidden",{status:403})
        const directKeys=direct?.keys||[]
        const directArgs=direct?[direct.actor,direct.peer,direct.generation]:[]

        if (await db.exists(conversationPolicyKey(chatId))) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })

        // Preflight ownership; the Lua script repeats the check and enqueues
        // owned Blob URLs atomically with the tombstone before any external call.
        const existing = await findMessage(chatId, messageId)
        if (!existing) return new Response("Message not found", { status: 404 })
        if (existing.senderId === "system" || existing.isDeleted) {
            return new Response("System-generated or already deleted messages cannot be deleted", { status: 400 })
        }
        if (existing.senderId !== userId && !canModerateGroupMessages) return new Response("Forbidden: You can only delete your own messages", { status: 403 })

        const rawResult = await db.eval(atomicDelete, [`chat:${chatId}:messages`, "media:cleanup", conversationPolicyKey(chatId), legacyMediaStateKey(existing.mediaUrl || ""), ...directKeys], [messageId, userId, String(Date.now()), String(canModerateGroupMessages), existing.mediaUrl || "", `chat:${chatId}:messages`, ...directArgs])
        const result = decodeResult(rawResult)
        if (result?.error) {
            if (result.error === "PLAINTEXT_POLICY_BLOCKED") return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
            if (result.error === "MEDIA_CHANGED") return new Response("Message attachment changed. Retry deletion.", { status: 409 })
            const status = result.error === "Message not found" ? 404 : result.error === "Forbidden" ? 403 : 400
            return new Response(result.error, { status })
        }

        // Metadata is already tombstoned. Blob deletion is now retryable: a
        // storage outage leaves a durable cleanup job instead of a live message
        // pointing at a deleted object (or a deleted message leaking the object).
        if (result.cleanupRecord) {
            try {
                const cleanup = JSON.parse(result.cleanupRecord) as { url: string }
                if (isLegacyBlobUrl(cleanup.url) && !(await db.exists(conversationPolicyKey(chatId)))) {
                    await processLegacyCleanupJob(result.cleanupRecord, cleanup.url, conversationPolicyKey(chatId))
                }
            } catch (error) {
                console.error("[message/delete] Blob cleanup deferred for retry")
            }
        }

        if (await db.exists(conversationPolicyKey(chatId))) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
        if(direct&&!(await directChatAuthorizationCurrent(db,chatId,direct)))return new Response("Forbidden",{status:403})
        if(await db.exists(conversationPolicyKey(chatId)))return new Response(PLAINTEXT_POLICY_ERROR,{status:409})
        await Promise.allSettled([
            pusherServer.trigger(
                toPusherKey(`private-chat:${chatId}`),
                "message_deleted",
                { messageId }
            )
        ])
        return new Response("OK")
    } catch (error) {
        console.error("[message/delete] Failed:", error)
        return new Response("Internal server error", { status: 500 })
    }
}
