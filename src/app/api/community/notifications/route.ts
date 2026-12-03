import { authOptions } from "@/lib/auth"
import { db } from "@/lib/db"
import { groupPreferencesKey, parseStoredGroupPreferences } from "@/lib/group-preferences"
import { rateLimit } from "@/lib/ratelimit"
import { getServerSession } from "next-auth"
import { z } from "zod"

export const dynamic = "force-dynamic"
const receiptSchema = z.object({ receipts: z.array(z.string().min(1).max(16000)).min(1).max(50) })
const notificationSchema = z.object({
  id: z.string(), senderId: z.literal("system"), receiverId: z.string().startsWith("group--"),
  senderName: z.string(), text: z.string().max(2000), timestamp: z.number(), communityId: z.string()
})
const response = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } })

export async function GET() {
  try {
    const session = await getServerSession(authOptions)
    const userId = session?.user?.id
    if (!userId) return response({ message: "Unauthorized" }, 401)
    const quota = await rateLimit(userId, "community-notification-read", { limit: 60, windowSeconds: 60 })
    if (!quota.success) return response({ message: "Too many requests" }, 429)
    const key = `user:${userId}:community-notifications`
    await db.zremrangebyscore(key, "-inf", Date.now() - 30 * 86400000)
    const rows = await db.zrange(key, 0, 49) as unknown[]
    const communityMembership = new Map<string, boolean>()
    const notifications = []
    for (const row of rows) {
      const receipt = typeof row === "string" ? row : JSON.stringify(row)
      let parsed
      try { parsed = notificationSchema.safeParse(JSON.parse(receipt)) }
      catch { await db.zrem(key, receipt); continue }
      if (!parsed.success) { await db.zrem(key, receipt); continue }
      const message = parsed.data
      const groupId = message.receiverId.slice("group--".length)
      const raw = await db.get(`group:${groupId}`)
      const group = raw ? (typeof raw === "string" ? JSON.parse(raw) : raw) as Group : null
      if (!group || group.communityId !== message.communityId || !group.memberIds.includes(userId)) {
        await db.zrem(key, receipt)
        continue
      }
      let belongs = communityMembership.get(message.communityId)
      if (belongs === undefined) {
        const communityRaw = await db.get(`community:${message.communityId}`)
        const community = communityRaw ? (typeof communityRaw === "string" ? JSON.parse(communityRaw) : communityRaw) as { memberIds?: string[] } : null
        belongs = Boolean(community?.memberIds?.includes(userId))
        communityMembership.set(message.communityId, belongs)
      }
      if (!belongs) {
        await db.zrem(key, receipt)
        continue
      }
      const preferences = parseStoredGroupPreferences(await db.get(groupPreferencesKey(userId, groupId)))
      if (preferences.status === "corrupt" || preferences.preferences.notifications === "muted") {
        await db.zrem(key, receipt)
        continue
      }
      notifications.push({ message, receipt })
    }
    const unreadCounts = await db.hgetall<Record<string, number>>(`user:${userId}:unread`) || {}
    return response({ notifications, unreadCounts, hasMore: rows.length === 50 })
  } catch {
    console.warn("[community-notifications] read failed")
    return response({ message: "Notification inbox unavailable" }, 503)
  }
}

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions)
    const userId = session?.user?.id
    if (!userId) return response({ message: "Unauthorized" }, 401)
    const quota = await rateLimit(userId, "community-notification-ack", { limit: 60, windowSeconds: 60 })
    if (!quota.success) return response({ message: "Too many requests" }, 429)
    const parsed = receiptSchema.safeParse(await req.json().catch(() => null))
    if (!parsed.success) return response({ message: "Invalid receipts" }, 400)
    await db.zrem(`user:${userId}:community-notifications`, ...Array.from(new Set(parsed.data.receipts)))
    return response({ success: true })
  } catch {
    console.warn("[community-notifications] acknowledgement failed")
    return response({ message: "Unable to acknowledge notifications" }, 503)
  }
}
