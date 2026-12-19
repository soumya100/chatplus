import { communityLegacyBlocked, communityLegacyPolicyKeys } from "@/lib/community-legacy-policy"
import { conversationPolicyKey, PLAINTEXT_POLICY_ERROR } from "@/lib/e2ee/conversation-policy"
import { authOptions } from "@/lib/auth"
import { db } from "@/lib/db"
import { getServerSession } from "next-auth"
import { pusherServer } from "@/lib/pusher"
import { toPusherKey } from "@/lib/utils"
import { rateLimit } from "@/lib/ratelimit"
import { nanoid } from "nanoid"
import { randomUUID } from "node:crypto"
import { validateCommunityRequestId } from "@/lib/community-request-id"
import { z } from "zod"
import { del } from "@vercel/blob"
import { attachmentKey, CommunityBodyTooLarge, readBoundedCommunityBody, decryptCommunityAttachment, isCommunityEncryptedBlobUrl, MAX_COMMUNITY_ATTACHMENT_BYTES, storeCommunityAttachment, validateCommunityAttachment, type StoredCommunityAttachment } from "@/lib/community-attachment"

export const dynamic = "force-dynamic"

const releaseAttachmentLease = `
-- community-attachment-lease-release-v1
if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end
return 0
`

const appendAnnouncement = `
-- community-announcement-cas-v1
local current = redis.call("GET", KEYS[1])
if current ~= ARGV[1] then return 0 end
local linkedIds=cjson.decode(current).groupIds or {}
local seen={}
local count=0
for _,id in ipairs(linkedIds) do
  if not seen[id] then seen[id]=true;count=count+1 end
end
if #KEYS<2+count then return -2 end
for index=#KEYS-count+1,#KEYS do
  if redis.call("EXISTS",KEYS[index])==1 then return -2 end
end
local deliveries = cjson.decode(ARGV[3])
local prior = redis.call("GET", KEYS[2])
if prior then return 2 end
for i, delivery in ipairs(deliveries) do
  local offset = 3 + (i - 1) * 3
  if redis.call("GET", KEYS[offset]) ~= delivery.expected then return 0 end
  for j = offset + 1, offset + 2 do
    local kind = redis.call("TYPE", KEYS[j]).ok
    if kind ~= "none" and kind ~= "zset" then return -1 end
  end
  for _, index in ipairs(delivery.notificationKeys or {}) do
    local kind = redis.call("TYPE", KEYS[index]).ok
    if kind ~= "none" and kind ~= "zset" then return -1 end
  end
  for _, index in ipairs(delivery.unreadKeys or {}) do
    local kind = redis.call("TYPE", KEYS[index]).ok
    if kind ~= "none" and kind ~= "hash" then return -1 end
    local value = redis.call("HGET", KEYS[index], delivery.chatId)
    if value and ((value ~= "0" and not string.match(value, "^[1-9]%d*$")) or #value > 14) then return -1 end
  end
end
local attachment = ARGV[5] and cjson.decode(ARGV[5]) or nil
if attachment then
  local recordIndex = tonumber(ARGV[6])
  local orphanIndex = tonumber(ARGV[7])
  local expiryIndex = tonumber(ARGV[8])
  if redis.call("TYPE", KEYS[recordIndex]).ok ~= "none" then return -1 end
  if redis.call("TYPE", KEYS[orphanIndex]).ok ~= "zset" then return -1 end
  if not redis.call("ZSCORE", KEYS[orphanIndex], attachment.blobUrl) then return -1 end
  local expiryKind = redis.call("TYPE", KEYS[expiryIndex]).ok
  if expiryKind ~= "none" and expiryKind ~= "zset" then return -1 end
end
redis.call("SET", KEYS[1], ARGV[2])
for i, delivery in ipairs(deliveries) do
  local offset = 3 + (i - 1) * 3
  redis.call("ZADD", KEYS[offset + 1], delivery.timestamp, delivery.message)
  redis.call("ZADD", KEYS[offset + 2], delivery.timestamp, delivery.outbox)
  for _, index in ipairs(delivery.unreadKeys or {}) do
    redis.call("HINCRBY", KEYS[index], delivery.chatId, 1)
  end
  for _, index in ipairs(delivery.notificationKeys or {}) do
    redis.call("ZADD", KEYS[index], delivery.timestamp, delivery.notification)
    -- Pending alerts are transient; durable message history and unread counts
    -- remain independent. Trim aged alerts and expire inactive inboxes.
    redis.call("ZREMRANGEBYSCORE", KEYS[index], "-inf", delivery.timestamp - 2592000000)
    redis.call("EXPIRE", KEYS[index], 2592000)
  end
end
if attachment then
  redis.call("SET", KEYS[tonumber(ARGV[6])], ARGV[5], "EX", 7776000)
  redis.call("ZREM", KEYS[tonumber(ARGV[7])], attachment.blobUrl)
  redis.call("ZADD", KEYS[tonumber(ARGV[8])], attachment.expiresAt, attachment.blobUrl)
end
redis.call("SET", KEYS[2], ARGV[4], "EX", 691200)
return 1
`

function decode<T>(raw: unknown): T {
  return (typeof raw === "string" ? JSON.parse(raw) : raw) as T
}

export async function GET(req: Request, { params }: { params: Promise<{ communityId: string }> }) {
  const { communityId } = await params
  const session = await getServerSession(authOptions)
  const userId = session?.user?.id
  const isSuperAdmin = Boolean(session?.user?.isSuperAdmin)
  if (!userId || session?.user?.mfaPending) return Response.json({ message: "Unauthorized" }, { status: 401 })
  const raw = await db.get(`community:${communityId}`)
  if (!raw) return Response.json({ message: "Community not found" }, { status: 404 })
  const community = decode<any>(raw)
  if (!(community.memberIds || []).includes(userId) && !isSuperAdmin) return Response.json({ message: "Not a community member" }, { status: 403 })
  if(await communityLegacyBlocked(community.groupIds))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
  const attachmentId = new URL(req.url).searchParams.get("attachment")
  if (attachmentId !== null) {
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(attachmentId)) return new Response("Not found", { status: 404 })
    try {
      const rawAttachment = await db.get(attachmentKey(communityId, attachmentId))
      if (!rawAttachment) return new Response("Attachment expired or unavailable", { status: 404 })
      const stored = decode<StoredCommunityAttachment>(rawAttachment)
      if (stored.id !== attachmentId || stored.communityId !== communityId || stored.expiresAt <= Date.now() || !isCommunityEncryptedBlobUrl(stored.blobUrl)) return new Response("Not found", { status: 404 })
      const quota = await rateLimit(userId, "community-attachment-download", { limit: 30, windowSeconds: 60 })
      if (!quota.success) return new Response("Too many downloads", { status: 429 })
      const encrypted = await fetch(stored.blobUrl, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15000) })
      if (!encrypted.ok) return new Response("Attachment unavailable", { status: 503 })
      const length = Number(encrypted.headers.get("content-length"))
      if (!Number.isSafeInteger(length) || length !== stored.fileSize + 28 || length > MAX_COMMUNITY_ATTACHMENT_BYTES + 28) return new Response("Attachment unavailable", { status: 503 })
      const bytes = decryptCommunityAttachment(Buffer.from(await encrypted.arrayBuffer()), communityId, attachmentId)
      if (bytes.length !== stored.fileSize) return new Response("Attachment unavailable", { status: 503 })
      const latestRaw = await db.get(`community:${communityId}`)
      if (!latestRaw || stored.expiresAt <= Date.now()) return new Response("Attachment expired or unavailable", { status: 404 })
      if (!isSuperAdmin && !(decode<any>(latestRaw).memberIds || []).includes(userId)) return new Response("Forbidden", { status: 403 })
      if(await communityLegacyBlocked(decode<any>(latestRaw).groupIds))return new Response(PLAINTEXT_POLICY_ERROR,{status:409})
      const filename = stored.fileName.replace(/[^a-zA-Z0-9._ -]/g, "_")
      return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="' + filename + '"', "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } })
    } catch {
      return new Response("Attachment unavailable", { status: 503 })
    }
  }
  if(await communityLegacyBlocked(community.groupIds))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
  return Response.json({ announcements: (community.announcements || []).slice(-100).reverse() }, {headers: {"Cache-Control":"private, no-store"}})
}

const schema = z.object({ text: z.string().trim().max(2000), requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).optional() })

export async function POST(req: Request, { params }: { params: Promise<{ communityId: string }> }) {
  const { communityId } = await params
  const session = await getServerSession(authOptions)
  const userId = session?.user?.id
  const isSuperAdmin = Boolean(session?.user?.isSuperAdmin)
  if (!userId || session?.user?.mfaPending) return Response.json({ message: "Unauthorized" }, { status: 401 })
  // Authorize and rate-limit before reading potentially expensive multipart data.
  const initialRaw = await db.get(`community:${communityId}`)
  if (!initialRaw) return Response.json({ message: "Community not found" }, { status: 404 })
  const initial = decode<any>(initialRaw)
  if (!isSuperAdmin && (!(initial.memberIds || []).includes(userId) || !(initial.adminIds || [initial.ownerId]).includes(userId))) return Response.json({ message: "Only community admins can post announcements" }, { status: 403 })
  if(await communityLegacyBlocked(initial.groupIds))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
  const quota = await rateLimit(userId, "community-broadcast", { limit: 10, windowSeconds: 60 })
  if (!quota.success) return Response.json({ message: "Too many announcements" }, { status: 429 })
  let input: unknown
  let fileBytes: Buffer | undefined
  let metadata: ReturnType<typeof validateCommunityAttachment> | undefined
  try {
    if (req.headers.get("content-type")?.startsWith("multipart/form-data")) {
      const body = await readBoundedCommunityBody(req, MAX_COMMUNITY_ATTACHMENT_BYTES + 65536)
      const form = await new Response(new Uint8Array(body), { headers: { "content-type": req.headers.get("content-type")! } }).formData()
      input = { text: form.get("text"), requestId: form.get("requestId") }
      const file = form.get("file")
      if (!(file instanceof File) || file.size > MAX_COMMUNITY_ATTACHMENT_BYTES || !file.size) return Response.json({ message: "Select a file no larger than 3 MiB" }, { status: 400 })
      fileBytes = Buffer.from(await file.arrayBuffer())
      metadata = validateCommunityAttachment(file.name, fileBytes)
    } else input = JSON.parse(new TextDecoder().decode(await readBoundedCommunityBody(req, 32768)))
  } catch (error) {
    if (error instanceof CommunityBodyTooLarge) return Response.json({ message: "Announcement request exceeds the allowed size" }, { status: 413 })
    return Response.json({ message: "Invalid attachment or announcement. Use PDF, PNG, JPEG or TXT up to 3 MiB." }, { status: 400 })
  }
  const parsed = schema.safeParse(input)
  if (!parsed.success || (!parsed.data.text && !metadata)) return Response.json({ message: "Enter announcement text or attach a file" }, { status: 400 })
  if (metadata && !parsed.data.requestId) return Response.json({ message: "Attachment request ID is required" }, { status: 400 })
  let storedAttachment: StoredCommunityAttachment | undefined

  const requestId = parsed.data.requestId || `v1-${Date.now()}-${nanoid()}`
  const validity = parsed.data.requestId ? validateCommunityRequestId(requestId) : "valid"
  if (validity !== "valid") return Response.json({ message: validity === "expired" ? "Request expired; check community history before resubmitting" : "Invalid request ID" }, { status: validity === "expired" ? 409 : 400 })
  const dedupeKey = `community:${communityId}:broadcast:${userId}:${requestId}`
  const leaseKey = `${dedupeKey}:upload-lease`
  const leaseToken = randomUUID()
  let leaseHeld = false
  try {
  for (let attempt = 0; attempt < 4; attempt++) {
    const raw = await db.get(`community:${communityId}`)
    if (!raw) return Response.json({ message: "Community not found" }, { status: 404 })
    const expected = typeof raw === "string" ? raw : JSON.stringify(raw)
    const community = decode<any>(raw)
    if (!(community.memberIds || []).includes(userId) && !isSuperAdmin) return Response.json({ message: "Not a community member" }, { status: 403 })
    if (!(community.adminIds || [community.ownerId]).includes(userId) && !isSuperAdmin) return Response.json({ message: "Only community admins can post announcements" }, { status: 403 })

    const policyKeys=communityLegacyPolicyKeys(community.groupIds)
    if(!policyKeys||await communityLegacyBlocked(community.groupIds))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
    const prior = await db.get(dedupeKey)
    if (prior) {
      const announcement = decode<any>(prior)
      if (announcement.text !== parsed.data.text || (announcement.attachment?.digest || "") !== (metadata?.digest || "") || (announcement.attachment?.fileName || "") !== (metadata?.fileName || "")) return Response.json({ message: "Request ID already used" }, { status: 409 })
      if(await communityLegacyBlocked(community.groupIds))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
      return Response.json({ success: true, announcement })
    }
    const announcement = {
      id: nanoid(12),
      authorId: userId,
      authorName: session.user.name || "Community admin",
      text: parsed.data.text,
      createdAt: Date.now(),
      ...(metadata ? { attachment: { ...metadata, id: storedAttachment?.id || nanoid(24) } } : {}),
    }
    if (metadata && fileBytes && announcement.attachment && !storedAttachment) {
      // Serialize uploads for the same request across concurrent invocations.
      // The lease is an optimization; the atomic broadcast CAS remains authoritative.
      if (!leaseHeld) {
        const acquired = await db.set(leaseKey, leaseToken, { nx: true, ex: 120 })
        if (!acquired) return Response.json({ message: "Attachment upload is already in progress. Retry this request shortly." }, { status: 409, headers: { "Retry-After": "3" } })
        leaseHeld = true
        // The other request may have committed between the first lookup and acquisition.
        if (await db.get(dedupeKey)) continue
      }
      try {
        storedAttachment = await storeCommunityAttachment(communityId, announcement.attachment.id, fileBytes, metadata)
        await db.zadd("media:orphans", { score: Date.now(), member: storedAttachment.blobUrl })
      } catch (error) {
        // Only fixed categories are safe here. SDK errors can contain URLs or credentials.
        const reason = storedAttachment ? "retention index"
          : error instanceof Error && error.message === "Community attachment encryption is not configured" ? "encryption configuration"
          : error instanceof Error && error.message === "Unexpected attachment storage URL" ? "storage URL validation"
          : "encrypted upload"
        console.error("[community-attachment] failed stage:", reason)
        if (storedAttachment) await del(storedAttachment.blobUrl).catch(() => { console.warn("[community-attachment] failed to clean unregistered encrypted object") })
        return Response.json({ message: "Encrypted attachment storage unavailable" }, { status: 503 })
      }
    }
    const next = { ...community, announcements: [...(community.announcements || []), announcement].slice(-100), updatedAt: Date.now() }
    const groupIds = Array.from(new Set<string>(community.groupIds || []))
    if (groupIds.length > 20) return Response.json({ message: "Too many linked groups" }, { status: 409 })
    const deliveries: { chatId: string; expected: string; timestamp: number; message: string; outbox: string; recipients: string[]; unreadKeys: number[]; notificationKeys: number[]; notification: string }[] = []
    const keys = [`community:${communityId}`, dedupeKey]
    for (const groupId of groupIds) {
      const groupRaw = await db.get(`group:${groupId}`)
      if (!groupRaw) return Response.json({ message: "Linked group missing; refresh community" }, { status: 409 })
      const group = decode<Group>(groupRaw)
      if (group.communityId !== communityId) return Response.json({ message: "Group linkage changed; refresh community" }, { status: 409 })
      const chatId = `group--${groupId}`
      const message = { id: nanoid(), senderId: "system", receiverId: chatId, senderName: community.name || "Community", text: announcement.text, timestamp: announcement.createdAt, communityId, communityAnnouncementId: announcement.id, ...(announcement.attachment ? { mediaType: "file", mediaUrl: `/api/community/${encodeURIComponent(communityId)}/announcements?attachment=${encodeURIComponent(announcement.attachment.id)}`, fileName: announcement.attachment.fileName, fileSize: announcement.attachment.fileSize } : {}) }
      const outbox = JSON.stringify({ event: "incoming-message", payload: message })
      keys.push(`group:${groupId}`, `chat:${chatId}:messages`, `chat:${chatId}:delivery:outbox`)
      deliveries.push({ chatId, expected: typeof groupRaw === "string" ? groupRaw : JSON.stringify(groupRaw), timestamp: announcement.createdAt, message: JSON.stringify(message), outbox, recipients: Array.from(new Set(group.memberIds || [])).filter(id => id !== userId), unreadKeys: [], notificationKeys: [], notification: JSON.stringify({ ...message, text: message.text || (announcement.attachment ? `Attachment: ${announcement.attachment.fileName}` : ""), senderName: `${community.name || "Community"} (${group.name || "Group"})` }) })
    }
    const unreadIndexes = new Map<string, number>()
    const notificationIndexes = new Map<string, number>()
    for (const delivery of deliveries) {
      for (const recipient of delivery.recipients) {
        let index = unreadIndexes.get(recipient)
        if (index === undefined) {
          keys.push(`user:${recipient}:unread`)
          index = keys.length
          unreadIndexes.set(recipient, index)
        }
        delivery.unreadKeys.push(index)
        let notificationIndex = notificationIndexes.get(recipient)
        if (notificationIndex === undefined) {
          keys.push(`user:${recipient}:community-notifications`)
          notificationIndex = keys.length
          notificationIndexes.set(recipient, notificationIndex)
        }
        delivery.notificationKeys.push(notificationIndex)
      }
    }
    const args = [expected, JSON.stringify(next), JSON.stringify(deliveries), JSON.stringify(announcement)]
    if (storedAttachment) {
      keys.push(attachmentKey(communityId, storedAttachment.id), "media:orphans", "community:attachment-expiry")
      args.push(JSON.stringify(storedAttachment), String(keys.length - 2), String(keys.length - 1), String(keys.length))
    }
    keys.push(...policyKeys)
    const result = await db.eval(appendAnnouncement, keys, args)
    if(Number(result)===-2)return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
    if (Number(result) === 2) continue
    if (Number(result) === -1) return Response.json({ message: "Broadcast storage unavailable" }, { status: 503 })
    if (Number(result) === 1) {
      if(await communityLegacyBlocked(community.groupIds))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
      await Promise.allSettled(deliveries.map(async delivery => {
        if(await db.exists(conversationPolicyKey(delivery.chatId)))return
        await pusherServer.trigger(toPusherKey(`private-chat:${delivery.chatId}`), "incoming-message", JSON.parse(delivery.message))
        await db.zrem(`chat:${delivery.chatId}:delivery:outbox`, delivery.outbox)
      }))
      // Wake-up is an optimization only. The durable per-user queue is
      // drained by authenticated clients, even if Pusher is unavailable.
      const channels = Array.from(notificationIndexes.keys(), id => toPusherKey(`private-user:${id}:chats`))
      for (let offset = 0; offset < channels.length; offset += 20) {
        try {
          await pusherServer.trigger(channels.slice(offset, offset + 20), "community_notification_pending", {})
        } catch {
          console.warn("[community-broadcast] wake-up failed; notifications retained")
        }
      }
      if(await communityLegacyBlocked(community.groupIds))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
      return Response.json({ success: true, announcement, deliveredGroups: deliveries.length }, { status: 201 })
    }
  }
  return Response.json({ message: "Community changed concurrently. Please retry." }, { status: 409 })
  } finally {
    if (leaseHeld) await db.eval(releaseAttachmentLease, [leaseKey], [leaseToken]).catch(() => { console.warn("[community-attachment] upload lease will expire") })
  }
}
