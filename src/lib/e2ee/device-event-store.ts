import { createHash } from "node:crypto"
import { db } from "../db"
import { listRegisteredDevices } from "./device-store"
import { deviceEventIdentity, DEVICE_EVENT_RETENTION_MS, type DeviceEventRequest } from "./device-event-contract"
import { verifyDeviceEventRequest } from "./device-event-policy"
import { friendshipGenerationKey } from "./friendship-generation"
import {conversationPolicyKey} from "./conversation-policy"
import {decodeDirectPolicy} from "./direct-message-policy"

const digest = (value: string) => createHash("sha256").update(value).digest("hex")
const registry = (id: string) => "e2ee:devices:" + digest(id)

// Recipient-scoped inbox, bounded pending records and retained acknowledged
// tombstones. Every read/write rechecks the exact registered identities,
// session version and both friendship indexes in the same Redis transaction.
const deviceEventAtomic = `
-- chatplus-e2ee-device-events-v1
local aRaw = redis.call("GET", KEYS[1])
local bRaw = redis.call("GET", KEYS[2])
if not aRaw or not bRaw then return {0,"{}"} end
local a = cjson.decode(aRaw)
local b = cjson.decode(bRaw)
if a.id ~= ARGV[1] or b.id ~= ARGV[2] or
   (a.suspendedAt and a.suspendedAt ~= cjson.null) or (b.suspendedAt and b.suspendedAt ~= cjson.null) or
   tonumber((a.auth or {}).sessionVersion or 0) ~= tonumber(ARGV[3]) then return {0,"{}"} end
-- Sibling transport is scoped to two distinct devices of the same active
-- account. Cross-account transport still requires mutual friendship/epoch.
local conversation=ARGV[16] or ""
local preparation=ARGV[17] or ""
local activation=ARGV[18] or ""
local baseKeys=conversation=="" and 9 or 12
if activation~="" then
  if preparation~="" or #KEYS~=baseKeys+1 or #ARGV[14]~=64 or (ARGV[1]==ARGV[2] and conversation=="") then return {0,"{}"} end
elseif preparation~="" then
  if #KEYS~=baseKeys+3 or #ARGV[14]~=64 or (ARGV[1]==ARGV[2] and conversation=="") then return {0,"{}"} end
elseif #KEYS~=baseKeys then return {0,"{}"} end
if ARGV[1]==ARGV[2] then
  if ARGV[4]==ARGV[7] then return {0,"{}"} end
  if conversation=="" then
    if ARGV[14]~="" then return {0,"{}"} end
  else
    if conversation==ARGV[1] then return {0,"{}"} end
    local friendRaw=redis.call("GET",KEYS[10])
    if not friendRaw then return {0,"{}"} end
    local friend=cjson.decode(friendRaw)
    if friend.id~=conversation or (friend.suspendedAt and friend.suspendedAt~=cjson.null) or
      redis.call("SISMEMBER",KEYS[11],conversation)~=1 or redis.call("SISMEMBER",KEYS[12],ARGV[1])~=1 or
      (redis.call("GET",KEYS[9]) or "")~=ARGV[14] then return {0,"{}"} end
  end
else
  if conversation~="" then return {0,"{}"} end
  if redis.call("SISMEMBER", KEYS[5], ARGV[2]) ~= 1 or redis.call("SISMEMBER", KEYS[6], ARGV[1]) ~= 1 then return {0,"{}"} end
  if (redis.call("GET",KEYS[9]) or "") ~= ARGV[14] then return {0,"{}"} end
end
local ownRaw = redis.call("HGET", KEYS[3], ARGV[4])
local peerRaw = redis.call("HGET", KEYS[4], ARGV[7])
if not ownRaw or not peerRaw then return {0,"{}"} end
local own = cjson.decode(ownRaw)
local peer = cjson.decode(peerRaw)
if own.deviceId ~= ARGV[4] or own.ed25519 ~= ARGV[5] or own.curve25519 ~= ARGV[6] or
   peer.deviceId ~= ARGV[7] or peer.ed25519 ~= ARGV[8] or peer.curve25519 ~= ARGV[9] or
   (own.revokedAt and own.revokedAt ~= cjson.null) or (peer.revokedAt and peer.revokedAt ~= cjson.null) then return {0,"{}"} end
local action = ARGV[10]
if action ~= "send" and action ~= "pull" and action ~= "ack" and action ~= "discard" then return {0,"{}"} end
local clock=redis.call("TIME")
local now=tonumber(clock[1])*1000+math.floor(tonumber(clock[2])/1000)
local signedAt=tonumber(ARGV[11])
if not signedAt or signedAt~=math.floor(signedAt) or math.abs(now-signedAt)>60000 then return {0,"{}"} end
local activatedAt=0
if activation~="" then
  -- The server verified the exact policy including its derived room ID.
  -- Recheck the identical value, permanent TTL and current pair atomically.
  local raw=redis.call("GET",KEYS[baseKeys+1])
  if not raw or raw~=ARGV[19] or redis.call("TTL",KEYS[baseKeys+1])~=-1 then return {0,"{}"} end
  local prefix="chatplus-e2ee-direct-v1:"
  if string.sub(raw,1,#prefix)~=prefix then return {0,"{}"} end
  local ok,p=pcall(cjson.decode,string.sub(raw,#prefix+1))
  local other=conversation=="" and ARGV[2] or conversation
  if not ok or type(p)~="table" or p.version~=1 or p.mode~="encrypted-direct" or p.activationId~=activation or p.generation~=ARGV[14] or
    type(p.participants)~="table" or #p.participants~=2 or not ((p.participants[1]==ARGV[1] and p.participants[2]==other) or (p.participants[2]==ARGV[1] and p.participants[1]==other)) or
    type(p.activatedAt)~="number" or p.activatedAt>now then return {0,"{}"} end
  activatedAt=p.activatedAt
elseif preparation~="" then
  -- Pre-activation only: existing latch, changed agreement, changed roster,
  -- auth version or friendship generation all deny the preparation inbox.
  if redis.call("EXISTS",KEYS[baseKeys+2])==1 then return {0,"{}"} end
  local consentRaw=redis.call("GET",KEYS[baseKeys+1])
  if not consentRaw then return {0,"{}"} end
  local ok,c=pcall(cjson.decode,consentRaw)
  local other=conversation=="" and ARGV[2] or conversation
  if not ok or type(c)~="table" or c.protocolVersion~=2 or c.state~="agreed" or c.directPreparationId~=preparation or c.friendshipGeneration~=ARGV[14] or
     type(c.expiresAt)~="number" or c.expiresAt<=now or
     not ((c.proposedBy==ARGV[1] and c.proposedTo==other) or (c.proposedTo==ARGV[1] and c.proposedBy==other)) then return {0,"{}"} end
  local otherAccount=b
  if conversation~="" then otherAccount=cjson.decode(redis.call("GET",KEYS[10])) end
  local ownVersion=c.proposedBy==ARGV[1] and c.proposerVersion or c.peerVersion
  local otherVersion=c.proposedBy==ARGV[1] and c.peerVersion or c.proposerVersion
  if ownVersion~=tonumber(ARGV[3]) or otherVersion~=tonumber((otherAccount.auth or {}).sessionVersion or 0) then return {0,"{}"} end
  local function exactRoster(key,roster)
    if type(roster)~="table" or #roster<1 or #roster>10 then return false end
    local rows=redis.call("HGETALL",key)
    local count=0
    for i=1,#rows,2 do
      local d=cjson.decode(rows[i+1])
      if not d.revokedAt or d.revokedAt==cjson.null then
        count=count+1
        local matched=false
        for _,p in ipairs(roster) do
          if p.deviceId==rows[i] and d.deviceId==p.deviceId and d.ed25519==p.ed25519 and d.curve25519==p.curve25519 then matched=true end
        end
        if not matched then return false end
      end
    end
    return count==#roster
  end
  local ownRoster=c.proposedBy==ARGV[1] and c.proposerRoster or c.peerRoster
  local otherRoster=c.proposedBy==ARGV[1] and c.peerRoster or c.proposerRoster
  if not exactRoster(KEYS[3],ownRoster) or not exactRoster(KEYS[baseKeys+3],otherRoster) then return {0,"{}"} end
end
local record=nil
if action=="send" then
  record=cjson.decode(ARGV[13])
  if type(record.proof)~="table" then return {0,"{}"} end
  local created=tonumber(record.proof.createdAt)
  if not created or created~=math.floor(created) or created<=0 or created>now or created<activatedAt or
     record.proof.timestamp~=signedAt or tonumber(record.expiresAt)~=created+604800000 or
     tonumber(record.expiresAt)<=now or (record.directActivationId or "")~=activation or (record.directPreparationId or "")~=preparation or (record.conversationAccountId or "")~=conversation or record.generation~=ARGV[14] or
     record.senderAccountId~=ARGV[1] or record.senderDeviceId~=ARGV[4] or
     record.recipientAccountId~=ARGV[2] or record.recipientDeviceId~=ARGV[7] or
     record.envelope.senderKey~=ARGV[6] or record.envelope.recipientKey~=ARGV[9] then return {0,"{}"} end
  record.queuedAt=now
end
if not redis.call("SET", KEYS[7], "1", "EX", 180, "NX") then return {-1,"{}"} end
local pending = 0
local history = 0
local visible = {}
local items = redis.call("HGETALL", KEYS[8])
for i=1,#items,2 do
  local id = items[i]
  local item = cjson.decode(items[i+1])
  if tonumber(item.expiresAt) <= now then
    redis.call("HDEL", KEYS[8], id)
  else
    history = history + 1
    if item.state == "pending" then
      pending = pending + 1
      if action == "pull" and (item.directActivationId or "")==activation and (item.directPreparationId or "")==preparation and (item.conversationAccountId or "")==conversation and item.generation == ARGV[14] and item.senderAccountId == ARGV[2] and item.senderDeviceId == ARGV[7] and item.recipientAccountId == ARGV[1] and item.recipientDeviceId == ARGV[4] and item.envelope.senderKey == ARGV[9] and item.envelope.recipientKey == ARGV[6] then
        table.insert(visible, item)
      end
    end
  end
end
if action == "pull" then
  table.sort(visible,function(x,y) if x.queuedAt == y.queuedAt then return x.eventId < y.eventId end return x.queuedAt < y.queuedAt end)
  local page = {}
  for i=1,math.min(20,#visible) do page[i] = visible[i] end
  return {1,cjson.encode({events=page,hasMore=#visible>20})}
end
local eventKey = ARGV[12]
local existingRaw = redis.call("HGET", KEYS[8], eventKey)
if action == "ack" or action == "discard" then
  if not existingRaw then return {-3,"{}"} end
  local item = cjson.decode(existingRaw)
  if (item.directActivationId or "")~=activation or (item.directPreparationId or "")~=preparation or (item.conversationAccountId or "")~=conversation or item.generation ~= ARGV[14] or item.senderAccountId ~= ARGV[2] or item.senderDeviceId ~= ARGV[7] or item.recipientAccountId ~= ARGV[1] or item.recipientDeviceId ~= ARGV[4] then return {0,"{}"} end
  local terminal="acknowledged"
  if action=="discard" then
    if item.fingerprint~=ARGV[15] then return {-2,"{}"} end
    terminal="discarded"
  end
  if item.state~="pending" and item.state~=terminal then return {-2,"{}"} end
  if item.state == "pending" then
    if item.envelope.senderKey~=ARGV[9] or item.envelope.recipientKey~=ARGV[6] then return {0,"{}"} end
    item.state = terminal
    if terminal=="discarded" then item.discardedAt=now else item.acknowledgedAt=now end
    item.envelope = nil
    item.proof = nil
    redis.call("HSET", KEYS[8], eventKey, cjson.encode(item))
  end
  return {1,cjson.encode({state=terminal})}
end
-- The signed send was validated before mutating nonce or inbox state.
if existingRaw then
  local existing = cjson.decode(existingRaw)
  if (existing.directActivationId or "")~=activation or (existing.directPreparationId or "")~=preparation or (existing.conversationAccountId or "")~=conversation or existing.generation ~= ARGV[14] or existing.fingerprint ~= record.fingerprint then return {-2,"{}"} end
  return {1,cjson.encode({state=existing.state})}
end
if pending >= 64 or history >= 512 then return {-4,"{}"} end
redis.call("HSET", KEYS[8], eventKey, cjson.encode(record))
redis.call("EXPIRE", KEYS[8], 691200)
return {1,cjson.encode({state="pending"})}
`

export async function processDeviceEvent(actor: string, authVersion: number, origin: string, request: DeviceEventRequest) {
  const peerAccount = request.peerAccountId
  const [ownDevices, peerDevices] = await Promise.all([listRegisteredDevices(actor), listRegisteredDevices(peerAccount)])
  const own = ownDevices.find(device => device.deviceId === request.deviceId)
  const peer = peerDevices.find(device => device.deviceId === request.peerDeviceId)
  if (!own || !peer || !verifyDeviceEventRequest(origin, actor, authVersion, request, own, peer)) return { status: 0, body: {} }
  const sending = request.action === "send"
  const senderAccount = sending ? actor : peerAccount
  const senderDevice = sending ? own.deviceId : peer.deviceId
  const recipientAccount = sending ? peerAccount : actor
  const recipientDevice = sending ? peer.deviceId : own.deviceId
  const id = "eventId" in request ? request.eventId : ""
  const eventKey = digest(JSON.stringify(request.directActivationId?["active-direct",senderAccount,senderDevice,recipientAccount,recipientDevice,request.conversationAccountId||"",request.generation,request.directActivationId,id]:request.directPreparationId?["direct-preparation",senderAccount,senderDevice,recipientAccount,recipientDevice,request.conversationAccountId||"",request.generation,request.directPreparationId,id]:request.conversationAccountId?["scoped",senderAccount,senderDevice,recipientAccount,recipientDevice,request.conversationAccountId,request.generation,id]:[senderAccount, senderDevice, recipientAccount, recipientDevice, request.generation, id]))
  const record = request.action === "send" ? {
    eventId: request.eventId, senderAccountId: actor, senderDeviceId: own.deviceId,
    recipientAccountId: peerAccount, recipientDeviceId: peer.deviceId, state: "pending",
    generation: request.generation,...(request.conversationAccountId?{conversationAccountId:request.conversationAccountId}:{}),...(request.directPreparationId?{directPreparationId:request.directPreparationId}:{}),...(request.directActivationId?{directActivationId:request.directActivationId}:{}), expiresAt: request.createdAt + DEVICE_EVENT_RETENTION_MS,
    fingerprint: digest(deviceEventIdentity(origin, actor, request)), envelope: request.envelope,
    proof: { authVersion, timestamp: request.timestamp, nonce: request.nonce, signature: request.signature, createdAt: request.createdAt },
  } : {}
  const keys = ["user:" + actor, "user:" + peerAccount, registry(actor), registry(peerAccount),
    "user:" + actor + ":friends", "user:" + peerAccount + ":friends",
    "e2ee:device-event-nonce:" + digest(JSON.stringify([actor, own.deviceId, request.nonce])),
    (request.directActivationId?"e2ee:active-direct-inbox:":request.directPreparationId?"e2ee:direct-preparation-inbox:":"e2ee:device-inbox:") + digest(JSON.stringify(request.directActivationId?[recipientAccount,recipientDevice,request.directActivationId]:request.directPreparationId?[recipientAccount,recipientDevice,request.directPreparationId]:[recipientAccount, recipientDevice])), friendshipGenerationKey(actor,request.conversationAccountId||peerAccount)]
  if(request.conversationAccountId)keys.push("user:"+request.conversationAccountId,"user:"+actor+":friends","user:"+request.conversationAccountId+":friends")
  if(request.directPreparationId){
    const other=request.conversationAccountId||peerAccount
    keys.push("e2ee:conversation-consent:"+digest(JSON.stringify([origin,...[actor,other].sort()])),conversationPolicyKey([actor,other].sort().join("--")),registry(other))
  }
  let rawPolicy=""
  if(request.directActivationId){
    const other=request.conversationAccountId||peerAccount
    const key=conversationPolicyKey([actor,other].sort().join("--"))
    const raw=await db.get(key)
    const current=decodeDirectPolicy(raw,origin,actor,other,request.generation)
    if(!current||current.activationId!==request.directActivationId||typeof raw!=="string")return {status:0,body:{}}
    rawPolicy=raw
    keys.push(key)
  }
  const [status, raw] = await db.eval(deviceEventAtomic, keys,
    [actor, peerAccount, String(authVersion), own.deviceId, own.ed25519, own.curve25519,
      peer.deviceId, peer.ed25519, peer.curve25519, request.action, String(request.timestamp), eventKey, JSON.stringify(record), request.generation, request.action==="discard"?request.fingerprint:"",request.conversationAccountId||"",request.directPreparationId||"",request.directActivationId||"",rawPolicy]) as [number | string, unknown]
  const body = typeof raw === "string" ? JSON.parse(raw) : raw
  if (Number(status) === 1 && request.action === "pull") {
    // Redis cjson encodes an empty Lua table as {} rather than [].
    if (!body || typeof body !== "object") throw new Error("Invalid inbox response")
    const result = body as { events?: unknown; hasMore?: boolean }
    if (result.events && !Array.isArray(result.events) && Object.keys(result.events).length === 0) result.events = []
    if (!Array.isArray(result.events) || typeof result.hasMore !== "boolean") throw new Error("Invalid inbox response")
  }
  return { status: Number(status), body }
}
