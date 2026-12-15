import { communityLegacyBlocked, communityLegacyPolicyKeys } from "@/lib/community-legacy-policy"
import { conversationPolicyKey, PLAINTEXT_POLICY_ERROR } from "@/lib/e2ee/conversation-policy"
import { authOptions } from "@/lib/auth"
import { db } from "@/lib/db"
import { rateLimit } from "@/lib/ratelimit"
import { pusherServer } from "@/lib/pusher"
import { toPusherKey } from "@/lib/utils"
import { getServerSession } from "next-auth"
import { nanoid } from "nanoid"
import { validateCommunityRequestId } from "@/lib/community-request-id"
import { createHash } from "node:crypto"
import { z } from "zod"

export const dynamic = "force-dynamic"

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("createPoll"), requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).optional(), question: z.string().trim().min(3).max(240), options: z.array(z.string().trim().min(1).max(100)).min(2).max(10), multiple: z.boolean().default(false) }),
  z.object({ action: z.literal("votePoll"), pollId: z.string().min(1), optionIds: z.array(z.string().min(1)).min(1).max(10) }),
  z.object({ action: z.literal("createEvent"), requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).optional(), title: z.string().trim().min(3).max(120), description: z.string().max(1000).optional(), startsAt: z.number().int().positive(), timeOptions: z.array(z.number().int().positive()).min(2).max(6).refine(times => new Set(times).size === times.length, "Time options must be unique").optional(), location: z.string().max(200).optional() }),
  z.object({ action: z.literal("voteEvent"), eventId: z.string().min(1), optionIds: z.array(z.string().min(1)).min(1).max(6) }),
  z.object({ action: z.literal("respondEvent"), eventId: z.string().min(1), response: z.enum(["going", "maybe", "not-going"]) })
])

// The entire feature document is updated inside one Redis Lua execution.
// This prevents concurrent requests from overwriting each other's votes,
// RSVPs, polls, events, or announcements.
const atomicFeatureUpdate = `
if redis.call("GET", KEYS[2]) ~= ARGV[5] then return cjson.encode({error = "Community changed"}) end
local linkedIds=cjson.decode(ARGV[5]).groupIds or {}
local seen={}
local count=0
for _,id in ipairs(linkedIds) do
  if not seen[id] then seen[id]=true;count=count+1 end
end
if #KEYS<2+count then return cjson.encode({error="PLAINTEXT_POLICY_BLOCKED"}) end
for index=#KEYS-count+1,#KEYS do
  if redis.call("EXISTS",KEYS[index])==1 then return cjson.encode({error="PLAINTEXT_POLICY_BLOCKED"}) end
end
local raw = redis.call("GET", KEYS[1])
local features = raw and cjson.decode(raw) or cjson.decode('{"polls":[],"events":[],"announcements":[]}')
features.polls = features.polls or cjson.decode("[]")
features.events = features.events or cjson.decode("[]")
features.announcements = features.announcements or cjson.decode("[]")
local userId = ARGV[1]
local action = ARGV[2]
local payload = cjson.decode(ARGV[3])
local result = nil
local dedupeIndex = tonumber(ARGV[6] or "0")
if dedupeIndex > 0 then
  local previous = redis.call("GET", KEYS[dedupeIndex])
  if previous then
    local record = cjson.decode(previous)
    if record.fingerprint ~= ARGV[7] then return cjson.encode({error = "Request ID already used"}) end
    return cjson.encode({replayed = true, result = record.result})
  end
end

if action == "createPoll" then
  table.insert(features.polls, 1, payload)
  while #features.polls > 100 do table.remove(features.polls) end
  result = payload
elseif action == "votePoll" then
  local poll = nil
  for _, item in ipairs(features.polls) do if item.id == payload.pollId then poll = item break end end
  if not poll or poll.closed then return cjson.encode({error = "Poll is unavailable"}) end
  local selected = {}
  for _, id in ipairs(payload.optionIds) do
    local found = false
    for _, option in ipairs(poll.options or {}) do if option.id == id then found = true break end end
    if not found then return cjson.encode({error = "Invalid poll selection"}) end
    if not selected[id] then selected[id] = true end
  end
  local count = 0
  for _ in pairs(selected) do count = count + 1 end
  if (not poll.multiple and count ~= 1) then return cjson.encode({error = "Invalid poll selection"}) end
  for _, option in ipairs(poll.options or {}) do
    option.votes = option.votes or cjson.decode("[]")
    for i = #option.votes, 1, -1 do if option.votes[i] == userId then table.remove(option.votes, i) end end
  end
  for _, option in ipairs(poll.options or {}) do
    if selected[option.id] then table.insert(option.votes, userId) end
  end
  result = poll
elseif action == "createEvent" then
  table.insert(features.events, 1, payload)
  while #features.events > 100 do table.remove(features.events) end
  result = payload
elseif action == "respondEvent" then
  local event = nil
  for _, item in ipairs(features.events) do if item.id == payload.eventId then event = item break end end
  if not event then return cjson.encode({error = "Event not found"}) end
  event.responses = event.responses or {going = cjson.decode("[]"), maybe = cjson.decode("[]"), ["not-going"] = cjson.decode("[]")}
  for _, status in ipairs({"going", "maybe", "not-going"}) do
    event.responses[status] = event.responses[status] or cjson.decode("[]")
    for i = #event.responses[status], 1, -1 do if event.responses[status][i] == userId then table.remove(event.responses[status], i) end end
  end
  table.insert(event.responses[payload.response], userId)
  result = event
elseif action == "voteEvent" then
  local event = nil
  for _, item in ipairs(features.events) do if item.id == payload.eventId then event = item break end end
  if not event then return cjson.encode({error = "Event not found"}) end
  if not event.timeOptions or #event.timeOptions == 0 then return cjson.encode({error = "This event has no time poll"}) end
  local selected = {}
  for _, id in ipairs(payload.optionIds) do
    local found = false
    for _, option in ipairs(event.timeOptions) do if option.id == id then found = true break end end
    if not found then return cjson.encode({error = "Invalid event time selection"}) end
    selected[id] = true
  end
  for _, option in ipairs(event.timeOptions) do
    option.votes = option.votes or cjson.decode("[]")
    for i = #option.votes, 1, -1 do if option.votes[i] == userId then table.remove(option.votes, i) end end
    if selected[option.id] then table.insert(option.votes, userId) end
  end
  result = event
else
  return cjson.encode({error = "Unsupported action"})
end

-- Redis' bundled cjson maps an empty Lua table to {}. Normalize the
-- list-valued fields explicitly so empty lists keep their JSON array contract.
local function normalizeFeatureArrays(encoded)
  encoded = string.gsub(encoded, '"polls":{}', '"polls":[]')
  encoded = string.gsub(encoded, '"events":{}', '"events":[]')
  encoded = string.gsub(encoded, '"timeOptions":{}', '"timeOptions":[]')
  encoded = string.gsub(encoded, '"announcements":{}', '"announcements":[]')
  encoded = string.gsub(encoded, '"votes":{}', '"votes":[]')
  encoded = string.gsub(encoded, '"going":{}', '"going":[]')
  encoded = string.gsub(encoded, '"maybe":{}', '"maybe":[]')
  encoded = string.gsub(encoded, '"not%-going":{}', '"not-going":[]')
  return encoded
end

local deliveries = cjson.decode(ARGV[4])
for i, delivery in ipairs(deliveries) do
  local offset = 3 + (i - 1) * 3
  if redis.call("GET", KEYS[offset]) ~= delivery.expected then return cjson.encode({error = "Community changed"}) end
  for j = offset + 1, offset + 2 do
    local kind = redis.call("TYPE", KEYS[j]).ok
    if kind ~= "none" and kind ~= "zset" then return cjson.encode({error = "Delivery storage unavailable"}) end
  end
  for _, index in ipairs(delivery.unreadKeys or {}) do
    local kind = redis.call("TYPE", KEYS[index]).ok
    if kind ~= "none" and kind ~= "hash" then return cjson.encode({error = "Delivery storage unavailable"}) end
    local value = redis.call("HGET", KEYS[index], delivery.chatId)
    if value and ((value ~= "0" and not string.match(value, "^[1-9]%d*$")) or #value > 14) then return cjson.encode({error = "Delivery storage unavailable"}) end
  end
  for _, index in ipairs(delivery.notificationKeys or {}) do
    local kind = redis.call("TYPE", KEYS[index]).ok
    if kind ~= "none" and kind ~= "zset" then return cjson.encode({error = "Delivery storage unavailable"}) end
  end
end
local encodedFeatures = normalizeFeatureArrays(cjson.encode(features))
local encodedResult = normalizeFeatureArrays(cjson.encode(result))
redis.call("SET", KEYS[1], encodedFeatures)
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
if dedupeIndex > 0 then
  redis.call("SET", KEYS[dedupeIndex], '{"fingerprint":"' .. ARGV[7] .. '","result":' .. encodedResult .. '}', "EX", 691200)
end
return '{"features":' .. encodedFeatures .. ',"result":' .. encodedResult .. '}'
`

export async function POST(req: Request, { params }: { params: Promise<{ communityId: string }> }) {
  const { communityId } = await params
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
    if (!parsed.success) return Response.json({ message: parsed.error.issues[0]?.message || "Invalid request" }, { status: 400 })

    const rawCommunity = await db.get(`community:${communityId}`)
    if (!rawCommunity) return Response.json({ message: "Community not found" }, { status: 404 })
    const group = (typeof rawCommunity === "string" ? JSON.parse(rawCommunity) : rawCommunity) as { memberIds?: string[]; adminIds?: string[]; ownerId: string; groupIds?: string[] }
    if (!(group.memberIds || []).includes(userId) && !isSuperAdmin) return Response.json({ message: "Not a community member" }, { status: 403 })

    const policyKeys=communityLegacyPolicyKeys(group.groupIds)
    if(!policyKeys||await communityLegacyBlocked(group.groupIds))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
    const action = parsed.data.action
    const isAdmin = (group.adminIds || [group.ownerId]).includes(userId) || isSuperAdmin
    if (["createPoll", "createEvent"].includes(action) && !isAdmin) return Response.json({ message: "Only community admins can publish" }, { status: 403 })
    const quota = await rateLimit(userId, "community-feature", { limit: 30, windowSeconds: 60 })
    if (!quota.success) return Response.json({ message: "Too many requests" }, { status: 429 })

    if ((parsed.data.action === "createPoll" || parsed.data.action === "createEvent") && parsed.data.requestId) {
      const validity = validateCommunityRequestId(parsed.data.requestId)
      if (validity !== "valid") return Response.json({ message: validity === "expired" ? "Request expired; check community history before resubmitting" : "Invalid request ID" }, { status: validity === "expired" ? 409 : 400 })
      const { requestId, ...input } = parsed.data
      const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex")
      const previous = await db.get(`community:${communityId}:feature-request:${userId}:${requestId}`)
      if (previous) {
        const record = typeof previous === "string" ? JSON.parse(previous) : previous as { fingerprint: string; result: unknown }
        if (record.fingerprint !== fingerprint) return Response.json({ message: "Request ID already used" }, { status: 409 })
        if(await communityLegacyBlocked(group.groupIds))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
        return Response.json({ success: true, result: record.result, replayed: true })
      }
    }
    const now = Date.now()
    let payload: Record<string, any>
    if (parsed.data.action === "createPoll") {
      payload = { id: nanoid(), question: parsed.data.question, options: parsed.data.options.map(label => ({ id: nanoid(), label, votes: [] })), multiple: parsed.data.multiple, createdBy: userId, createdAt: now, closed: false }
    } else if (parsed.data.action === "createEvent") {
      if (parsed.data.startsAt < now || (parsed.data.timeOptions || []).some(time => time < now)) return Response.json({ message: "Event times must be in the future" }, { status: 400 })
      const { action: _action, requestId: _requestId, timeOptions, ...eventData } = parsed.data
      payload = { id: nanoid(), ...eventData, timeOptions: (timeOptions || []).map(startsAt => ({ id: nanoid(), startsAt, votes: [] })), createdBy: userId, createdAt: now, responses: { going: [], maybe: [], "not-going": [] } }
    } else if (parsed.data.action === "votePoll") {
      payload = { pollId: parsed.data.pollId, optionIds: Array.from(new Set(parsed.data.optionIds)) }
    } else if (parsed.data.action === "voteEvent") {
      payload = { eventId: parsed.data.eventId, optionIds: Array.from(new Set(parsed.data.optionIds)) }
    } else {
      payload = { eventId: parsed.data.eventId, response: parsed.data.response }
    }

    const key = `community:${communityId}:features`
    const keys = [key, `community:${communityId}`]
    const deliveries: { chatId: string; expected: string; timestamp: number; message: string; outbox: string; recipients: string[]; unreadKeys: number[]; notificationKeys: number[]; notification: string }[] = []
    const groupIds = Array.from(new Set(group.groupIds || []))
    if (groupIds.length > 20) return Response.json({ message: "Too many linked groups" }, { status: 409 })
    if (action === "createPoll" || action === "createEvent") {
      for (const groupId of groupIds) {
        const raw = await db.get(`group:${groupId}`)
        if (!raw) return Response.json({ message: "Community changed" }, { status: 409 })
        const linked = (typeof raw === "string" ? JSON.parse(raw) : raw) as Group
        if (linked.communityId !== communityId) return Response.json({ message: "Community changed" }, { status: 409 })
        const chatId = `group--${groupId}`
        const featureType = action === "createPoll" ? "poll" : "event"
        const message = { id: nanoid(), senderId: userId, senderName: session.user.name || "Community admin", receiverId: chatId, timestamp: now, text: featureType === "poll" ? `Community poll: ${payload.question}` : `Community event: ${payload.title}`, featureType, featureId: payload.id, communityId }
        keys.push(`group:${groupId}`, `chat:${chatId}:messages`, `chat:${chatId}:delivery:outbox`)
        deliveries.push({ chatId, expected: typeof raw === "string" ? raw : JSON.stringify(raw), timestamp: now, message: JSON.stringify(message), outbox: JSON.stringify({ event: "incoming-message", payload: message }), recipients: Array.from(new Set(linked.memberIds || [])).filter(id => id !== userId), unreadKeys: [], notificationKeys: [], notification: JSON.stringify({ ...message, senderId: "system" }) })
      }
    }
    const indexes = new Map<string, [number, number]>()
    for (const delivery of deliveries) for (const recipient of delivery.recipients) {
      let pair = indexes.get(recipient)
      if (!pair) {
        keys.push(`user:${recipient}:unread`, `user:${recipient}:community-notifications`)
        pair = [keys.length - 1, keys.length]
        indexes.set(recipient, pair)
      }
      delivery.unreadKeys.push(pair[0])
      delivery.notificationKeys.push(pair[1])
    }
    let dedupeIndex = 0
    let fingerprint = ""
    if (parsed.data.action === "createPoll" || parsed.data.action === "createEvent") {
      const { requestId, ...input } = parsed.data
      keys.push(`community:${communityId}:feature-request:${userId}:${requestId || `v1-${Date.now()}-${nanoid()}`}`)
      dedupeIndex = keys.length
      fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex")
    }
    keys.push(...policyKeys)
    const rawResult = await db.eval(atomicFeatureUpdate, keys, [userId, action, JSON.stringify(payload), JSON.stringify(deliveries), typeof rawCommunity === "string" ? rawCommunity : JSON.stringify(rawCommunity), String(dedupeIndex), fingerprint])
    const updated = typeof rawResult === "string" ? JSON.parse(rawResult) : rawResult as any
    if (updated?.error) {
      if(updated.error==="PLAINTEXT_POLICY_BLOCKED")return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
      const status = updated.error === "Delivery storage unavailable" ? 503 : updated.error === "Community changed" || updated.error === "Request ID already used" ? 409 : updated.error === "Poll is unavailable" || updated.error === "Event not found" ? 404 : 400
      return Response.json({ message: updated.error }, { status })
    }

    if(await communityLegacyBlocked(group.groupIds))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
    if (updated.replayed) return Response.json({ success: true, result: updated.result, replayed: true })
    await Promise.allSettled(deliveries.map(async delivery => {
      if(await db.exists(conversationPolicyKey(delivery.chatId)))return
      await pusherServer.trigger(toPusherKey(`private-chat:${delivery.chatId}`), "incoming-message", JSON.parse(delivery.message))
      await db.zrem(`chat:${delivery.chatId}:delivery:outbox`, delivery.outbox)
    }))
    const channels = groupIds.map(id => toPusherKey(`private-chat:group--${id}`))
    if (channels.length && !(await communityLegacyBlocked(group.groupIds))) {
      try { await pusherServer.trigger(channels, "community_feature_updated", { communityId, action, featureId: updated.result.id }) }
      catch { console.warn("[community-features] realtime refresh failed") }
    }
    const personalChannels = Array.from(indexes.keys(), id => toPusherKey(`private-user:${id}:chats`))
    for (let offset = 0; offset < personalChannels.length; offset += 20) {
      try { await pusherServer.trigger(personalChannels.slice(offset, offset + 20), "community_notification_pending", {}) }
      catch { console.warn("[community-features] notification wake-up failed") }
    }
    if(await communityLegacyBlocked(group.groupIds))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
    return Response.json({ success: true, result: updated.result, features: updated.features })
  } catch (error) {
    console.error("Community feature action failed:", error)
    return Response.json({ message: "Unable to update community feature" }, { status: 500 })
  }
}

export async function GET(_req: Request, { params }: { params: Promise<{ communityId: string }> }) {
  const { communityId } = await params
  try {
    const session = await getServerSession(authOptions)
    const userId = session?.user?.id
    const isSuperAdmin = Boolean(session?.user?.isSuperAdmin)
    if (!userId || session?.user?.mfaPending) return Response.json({ message: "Unauthorized" }, { status: 401 })
    const rawCommunity = await db.get(`community:${communityId}`)
    if (!rawCommunity) return Response.json({ message: "Community not found" }, { status: 404 })
    const group = (typeof rawCommunity === "string" ? JSON.parse(rawCommunity) : rawCommunity) as { memberIds?: string[]; adminIds?: string[]; ownerId: string; groupIds?: string[] }
    if (!(group.memberIds || []).includes(userId) && !isSuperAdmin) return Response.json({ message: "Not a community member" }, { status: 403 })
    if(await communityLegacyBlocked(group.groupIds))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
    const raw = await db.get(`community:${communityId}:features`)
    const features = (typeof raw === "string" ? JSON.parse(raw) : raw) || { polls: [], events: [], announcements: [] }
    features.polls = (features.polls || []).map((poll: any) => ({
      ...poll,
      myOptionIds: (poll.options || []).filter((option: any) => (option.votes || []).includes(userId)).map((option: any) => option.id)
    }))
    features.events = (features.events || []).map((event: any) => ({
      ...event,
      myOptionIds: (event.timeOptions || []).filter((option: any) => (option.votes || []).includes(userId)).map((option: any) => option.id),
      myResponse: ["going", "maybe", "not-going"].find(status => (event.responses?.[status] || []).includes(userId)) || null
    }))
    if(await communityLegacyBlocked(group.groupIds))return Response.json({message:PLAINTEXT_POLICY_ERROR},{status:409})
    return Response.json({ features })
  } catch (error) {
    console.error("Community feature read failed:", error)
    return Response.json({ message: "Unable to load community features" }, { status: 500 })
  }
}
