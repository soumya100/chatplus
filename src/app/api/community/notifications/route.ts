import {conversationPolicyKey} from "@/lib/e2ee/conversation-policy"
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
    if (!userId || session?.user?.mfaPending) return response({ message: "Unauthorized" }, 401)
    const quota = await rateLimit(userId, "community-notification-read", { limit: 60, windowSeconds: 60 })
    if (!quota.success) return response({ message: "Too many requests" }, 429)
    const key = `user:${userId}:community-notifications`
    await db.zremrangebyscore(key, "-inf", Date.now() - 30 * 86400000)
    const rows = await db.zrange(key, 0, 49) as unknown[]
    const communityMembership = new Map<string, boolean>()
    const notifications = []
    const invalidReceipts: string[] = []
    const candidates = []
    for (const row of rows) {
      const receipt = typeof row === "string" ? row : JSON.stringify(row)
      try {
        const parsed = notificationSchema.safeParse(JSON.parse(receipt))
        if (!parsed.success) { invalidReceipts.push(receipt); continue }
        candidates.push({ receipt, message: parsed.data, groupId: parsed.data.receiverId.slice("group--".length) })
      } catch { invalidReceipts.push(receipt) }
    }

    // Resolve each distinct group, preference and community once per page.
    // One Redis pipeline replaces up to 150 sequential network round trips.
    const groupIds = Array.from(new Set(candidates.map(item => item.groupId)))
    const communityIds = Array.from(new Set(candidates.map(item => item.message.communityId)))
    const groupRows = new Map<string, Group | null>()
    const preferences = new Map<string, ReturnType<typeof parseStoredGroupPreferences>>()
    const membership = new Map<string, boolean>()
    const reserved=new Set<string>()
    if (candidates.length) {
      const pipeline = db.pipeline()
      for (const id of groupIds) pipeline.get(`group:${id}`)
      for (const id of groupIds) pipeline.get(groupPreferencesKey(userId, id))
      for (const id of communityIds) pipeline.get(`community:${id}`)
      for (const id of groupIds) pipeline.get(conversationPolicyKey("group--"+id))
      const values = await pipeline.exec() as unknown[]
      if (values.length !== groupIds.length * 3 + communityIds.length) throw new Error("Incomplete notification authorization lookup")
      for (let i = 0; i < groupIds.length; i++) {
        const raw = values[i]
        groupRows.set(groupIds[i], raw ? (typeof raw === "string" ? JSON.parse(raw) : raw) as Group : null)
        preferences.set(groupIds[i], parseStoredGroupPreferences(values[groupIds.length + i]))
        if(values[groupIds.length*2+communityIds.length+i]!=null)reserved.add(groupIds[i])
      }
      for (let i = 0; i < communityIds.length; i++) {
        const raw = values[groupIds.length * 2 + i]
        const community = raw ? (typeof raw === "string" ? JSON.parse(raw) : raw) as { memberIds?: string[] } : null
        membership.set(communityIds[i], Boolean(community?.memberIds?.includes(userId)))
      }
    }
    for (const { receipt, message, groupId } of candidates) {
      const group = groupRows.get(groupId)
      const preference = preferences.get(groupId)
      if (reserved.has(groupId)||!group || group.communityId !== message.communityId || !group.memberIds.includes(userId) ||
          !membership.get(message.communityId) || !preference || preference.status === "corrupt" || preference.preferences.notifications === "muted") {
        invalidReceipts.push(receipt)
        continue
      }
      notifications.push({ message, receipt })
    }
    // Recheck once per group before exposing queued plaintext.
    for(const id of groupIds)if(!reserved.has(id)&&await db.exists(conversationPolicyKey("group--"+id)))reserved.add(id)
    const visible=notifications.filter(item=>!reserved.has(item.message.receiverId.slice(7)))
    for(const item of notifications)if(reserved.has(item.message.receiverId.slice(7)))invalidReceipts.push(item.receipt)
    if (invalidReceipts.length) await db.zrem(key, ...invalidReceipts)
    const unreadCounts = await db.hgetall<Record<string, number>>(`user:${userId}:unread`) || {}
    return response({ notifications:visible, unreadCounts, hasMore: rows.length === 50 })
  } catch {
    console.warn("[community-notifications] read failed")
    return response({ message: "Notification inbox unavailable" }, 503)
  }
}

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions)
    const userId = session?.user?.id
    if (!userId || session?.user?.mfaPending) return response({ message: "Unauthorized" }, 401)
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
