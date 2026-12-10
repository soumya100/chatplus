import { conversationPolicyKey, PLAINTEXT_POLICY_ERROR } from "@/lib/e2ee/conversation-policy"
import { authOptions } from "@/lib/auth"
import { hasCurrentChatAccess } from "@/lib/chat-access"
import { db } from "@/lib/db"
import { pusherServer } from "@/lib/pusher"
import { toPusherKey } from "@/lib/utils"
import { getServerSession } from "next-auth"
import { z } from "zod"

const editValidator = z.object({
    messageId: z.string().min(1),
    chatId: z.string().min(1),
    newText: z.string().max(2000).default("")
})

const atomicEdit = `
if redis.call("EXISTS", KEYS[2]) == 1 then return cjson.encode({error = "PLAINTEXT_POLICY_BLOCKED"}) end
local rows = redis.call("ZRANGE", KEYS[1], 0, -1)
for _, raw in ipairs(rows) do
  local ok, message = pcall(cjson.decode, raw)
  if ok and message.id == ARGV[1] then
    if message.senderId == "system" or message.isDeleted then
      return cjson.encode({error = "Message cannot be edited"})
    end
    if message.senderId ~= ARGV[2] then
      return cjson.encode({error = "Forbidden"})
    end
    if (not message.mediaUrl or message.mediaUrl == cjson.null) and string.len(string.gsub(ARGV[3], "%s", "")) == 0 then
      return cjson.encode({error = "Message text cannot be empty"})
    end
    message.text = ARGV[3]
    message.isEdited = true
    local updated = cjson.encode(message)
    redis.call("ZREM", KEYS[1], raw)
    redis.call("ZADD", KEYS[1], tonumber(message.timestamp), updated)
    return cjson.encode({message = message})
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

        const parsed = editValidator.safeParse(await req.json())
        if (!parsed.success) return new Response("Invalid request payload", { status: 422 })
        const { messageId, chatId, newText } = parsed.data

        if (!(await hasCurrentChatAccess(db, chatId, userId))) return new Response("Forbidden", { status: 403 })

        const rawResult = await db.eval(atomicEdit, [`chat:${chatId}:messages`, conversationPolicyKey(chatId)], [messageId, userId, newText])
        const result = decodeResult(rawResult)
        if (result?.error) {
            if (result.error === "PLAINTEXT_POLICY_BLOCKED") return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
            const status = result.error === "Message not found" ? 404 : result.error === "Forbidden" ? 403 : 400
            return new Response(result.error, { status })
        }

        if (await db.exists(conversationPolicyKey(chatId))) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
        await Promise.allSettled([
            pusherServer.trigger(
                toPusherKey(`private-chat:${chatId}`),
                "message_edited",
                { messageId, text: newText, isEdited: true }
            )
        ])
        return new Response("OK")
    } catch (error) {
        console.error("[message/edit] Failed:", error)
        return new Response("Internal server error", { status: 500 })
    }
}
