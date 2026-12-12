import { conversationPolicyKey, PLAINTEXT_POLICY_ERROR } from "@/lib/e2ee/conversation-policy"
import { authOptions } from "@/lib/auth"
import { hasCurrentChatAccess } from "@/lib/chat-access"
import { db } from "@/lib/db"
import { resolveAdminIds } from "@/lib/group"
import { pusherServer } from "@/lib/pusher"
import { toPusherKey } from "@/lib/utils"
import { getServerSession } from "next-auth"
import { z } from "zod"

export const dynamic = "force-dynamic"

const schema = z.object({ messageId: z.string().min(1), pinned: z.boolean() })

// Locate and replace the sorted-set member in one Redis operation. This keeps
// a concurrent edit/reaction/delete from being overwritten by a stale pin copy.
const atomicPinUpdate = `
if redis.call("EXISTS",KEYS[2])==1 then return cjson.encode({error="PLAINTEXT_POLICY_BLOCKED"}) end
if redis.call("GET",KEYS[3])~=ARGV[5] then return cjson.encode({error="GROUP_CHANGED"}) end
local rows = redis.call("ZRANGE", KEYS[1], 0, -1)
for _, raw in ipairs(rows) do
  local ok, message = pcall(cjson.decode, raw)
  if ok and message.id == ARGV[1] then
    if message.senderId == "system" or message.isDeleted then return cjson.encode({error = "Message cannot be pinned"}) end
    local shouldPin = ARGV[2] == "true"
    if (message.isPinned == true) == shouldPin then return raw end
    message.isPinned = shouldPin
    if shouldPin then
      message.pinnedAt = tonumber(ARGV[3])
      message.pinnedBy = ARGV[4]
    else
      message.pinnedAt = nil
      message.pinnedBy = nil
    end
    local updated = cjson.encode(message)
    redis.call("ZREM", KEYS[1], raw)
    redis.call("ZADD", KEYS[1], tonumber(message.timestamp), updated)
    return updated
  end
end
return nil
`

export async function POST(req: Request, { params }: { params: Promise<{ groupId: string }> }) {
  const { groupId } = await params
  try {
    const session = await getServerSession(authOptions)
    const userId = session?.user?.id
    const isSuperAdmin = Boolean(session?.user?.isSuperAdmin)
    if (!userId || session?.user?.mfaPending) return Response.json({ message: "Unauthorized" }, { status: 401 })
    let body: unknown
    try {
      body = await req.json()
    } catch {
      return Response.json({ message: "Request body must be valid JSON" }, { status: 400 })
    }
    const parsed = schema.safeParse(body)
    if (!parsed.success) return Response.json({ message: "Invalid pin request" }, { status: 400 })

    if(!/^[A-Za-z0-9_-]{1,128}$/.test(groupId))return Response.json({message:"Invalid group ID"},{status:400})
    const policyKey=conversationPolicyKey(`group--${groupId}`)
    const rawGroup = await db.get(`group:${groupId}`)
    if (!rawGroup) return Response.json({ message: "Group not found" }, { status: 404 })
    const group = (typeof rawGroup === "string" ? JSON.parse(rawGroup) : rawGroup) as Group
    if (!isSuperAdmin && !(await hasCurrentChatAccess(db, `group--${groupId}`, userId))) return Response.json({ message: "Not a group member" }, { status: 403 })
    const isAdmin = resolveAdminIds(group).includes(userId) || isSuperAdmin
    if (group.settings?.onlyAdminsCanPinMessages && !isAdmin) return Response.json({ message: "Only admins can pin messages" }, { status: 403 })

    if(await db.exists(policyKey))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
    const key = `chat:group--${groupId}:messages`
    const rawUpdated = await db.eval(atomicPinUpdate, [key,policyKey,`group:${groupId}`], [parsed.data.messageId, String(parsed.data.pinned), String(Date.now()), userId,typeof rawGroup==="string"?rawGroup:JSON.stringify(rawGroup)])
    if (!rawUpdated) return Response.json({ message: "Message cannot be pinned" }, { status: 404 })
    const updated = typeof rawUpdated === "string" ? JSON.parse(rawUpdated) : rawUpdated as any
    if(updated?.error==="PLAINTEXT_POLICY_BLOCKED")return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
    if(updated?.error==="GROUP_CHANGED")return Response.json({message:"Group changed. Refresh and retry."},{status:409})
    if (updated?.error) return Response.json({ message: updated.error }, { status: 404 })
    if(await db.exists(policyKey)||!(await db.exists(`group:${groupId}`)))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})

    await Promise.allSettled([pusherServer.trigger(toPusherKey(`private-chat:group--${groupId}`), "message_pin_updated", updated)])
    return Response.json({ success: true, message: updated })
  } catch (error) {
    console.error("Group pin action failed:", error)
    return Response.json({ message: "Unable to update pinned message" }, { status: 500 })
  }
}

export async function GET(_req: Request, { params }: { params: Promise<{ groupId: string }> }) {
  const { groupId } = await params
  try {
    const session = await getServerSession(authOptions)
    const userId = session?.user?.id
    if (!userId || session?.user?.mfaPending) return Response.json({ message: "Unauthorized" }, { status: 401 })
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(groupId))return Response.json({message:"Invalid group ID"},{status:400})
    const policyKey=conversationPolicyKey(`group--${groupId}`)
    const rawGroup = await db.get(`group:${groupId}`)
    if (!rawGroup) return Response.json({ message: "Group not found" }, { status: 404 })
    const group = (typeof rawGroup === "string" ? JSON.parse(rawGroup) : rawGroup) as Group
    if (!session.user.isSuperAdmin && !(await hasCurrentChatAccess(db, `group--${groupId}`, userId))) return Response.json({ message: "Not a group member" }, { status: 403 })
    if(await db.exists(policyKey))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
    const rows = await db.zrange(`chat:group--${groupId}:messages`, 0, -1) as unknown[]
    const messages: Message[] = []
    for (const row of rows) {
      try {
        const item = (typeof row === "string" ? JSON.parse(row) : row) as Message
        if (item.isPinned && !item.isDeleted && (!item.expiresAt || item.expiresAt > Date.now())) messages.push(item)
      } catch {}
    }
    messages.sort((a,b) => (b.pinnedAt || b.timestamp) - (a.pinnedAt || a.timestamp))
    if(await db.exists(policyKey))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
    return Response.json({ messages: messages.slice(0, 10) })
  } catch (error) {
    console.error("Pinned message read failed:", error)
    return Response.json({ message: "Unable to load pinned messages" }, { status: 500 })
  }
}
