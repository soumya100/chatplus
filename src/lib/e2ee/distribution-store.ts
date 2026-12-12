import { createHash } from "node:crypto"
import { db } from "../db"
import { listRegisteredDevices } from "./device-store"
import { matrixUserForAccount } from "./prekey-policy"
import { verifyDistributionRequest, type DistributionRequest } from "./distribution-policy"
import { friendshipGenerationKey } from "./friendship-generation"

const digest = (value: string) => createHash("sha256").update(value).digest("hex")
const registry = (account: string) => "e2ee:devices:" + digest(account)
const bundleKey = (account: string, device: string) => "e2ee:initial-keys:" + digest(JSON.stringify([account, device]))
const consumedKey = (account: string, device: string) => "e2ee:claimed-prekeys:" + digest(JSON.stringify([account, device]))

// Every decision that authorizes access or consumes a prekey is made in this
// transaction. No SuperAdmin exception, no fallback key, no reuse of a claimed
// one-time key even after a response is lost. Redis keys are all supplied by
// the caller so environment namespace isolation remains effective.
const distributeKeysAtomic = `
-- chatplus-e2ee-key-distribution-v1
local senderRaw = redis.call("GET", KEYS[1])
local targetRaw = redis.call("GET", KEYS[2])
if not senderRaw or not targetRaw then return {0, "{}"} end
local sender = cjson.decode(senderRaw)
local target = cjson.decode(targetRaw)
if sender.id ~= ARGV[1] or target.id ~= ARGV[2] or
   (sender.suspendedAt and sender.suspendedAt ~= cjson.null) or
   (target.suspendedAt and target.suspendedAt ~= cjson.null) or
   tonumber((sender.auth or {}).sessionVersion or 0) ~= tonumber(ARGV[3]) then return {0, "{}"} end
if ARGV[1] ~= ARGV[2] and (redis.call("SISMEMBER", KEYS[5], ARGV[2]) ~= 1 or redis.call("SISMEMBER", KEYS[6], ARGV[1]) ~= 1) then return {0, "{}"} end
local ownRaw = redis.call("HGET", KEYS[3], ARGV[4])
if not ownRaw then return {0, "{}"} end
local own = cjson.decode(ownRaw)
if own.deviceId ~= ARGV[4] or own.ed25519 ~= ARGV[5] or own.curve25519 ~= ARGV[6] or (own.revokedAt and own.revokedAt ~= cjson.null) then return {0, "{}"} end
if ARGV[7] ~= "query" and ARGV[7] ~= "claim" then return {0, "{}"} end
-- The last two arguments are signed freshness and friendship generation.
-- The final explicit key is the generation; all bundle/claim offsets use
-- the last device argument rather than the total argument count.
local lastDevice=#ARGV-2
if lastDevice<7 or lastDevice>17 then return {0,"{}"} end
if ARGV[7]=="claim" and (lastDevice~=8 or #KEYS~=lastDevice+3) then return {0,"{}"} end
if ARGV[7]=="query" and #KEYS~=lastDevice+1 then return {0,"{}"} end
local generation=ARGV[#ARGV]
if ARGV[1]==ARGV[2] then
  if generation~="" or (ARGV[7]=="claim" and ARGV[8]==ARGV[4]) then return {0,"{}"} end
elseif (redis.call("GET",KEYS[#KEYS]) or "")~=generation then return {0,"{}"} end
local clock=redis.call("TIME")
local now=tonumber(clock[1])*1000+math.floor(tonumber(clock[2])/1000)
local signedAt=tonumber(ARGV[#ARGV-1])
if not signedAt or signedAt~=math.floor(signedAt) or math.abs(now-signedAt)>60000 then return {0,"{}"} end
if not redis.call("SET", KEYS[7], "1", "EX", 180, "NX") then return {-1, "{}"} end
local output = {}
for i = 8, lastDevice do
  local id = ARGV[i]
  if ARGV[7]=="query" or id ~= ARGV[4] or ARGV[1] ~= ARGV[2] then
    local deviceRaw = redis.call("HGET", KEYS[4], id)
    local raw = redis.call("GET", KEYS[i])
    if deviceRaw and raw then
      local device = cjson.decode(deviceRaw)
      local bundle = cjson.decode(raw)
      local signed = bundle.device_keys
      if device.deviceId == id and (not device.revokedAt or device.revokedAt == cjson.null) and signed and
         signed.device_id == id and signed.keys["ed25519:" .. id] == device.ed25519 and signed.keys["curve25519:" .. id] == device.curve25519 then
        if ARGV[7] == "query" then output[id] = signed
        else
          local ids = {}
          local pool = bundle.one_time_keys or {}
          if KEYS[lastDevice + 2] then
            local refillRaw = redis.call("GET", KEYS[lastDevice + 2])
            if refillRaw then
              for keyId, key in pairs(cjson.decode(refillRaw).one_time_keys or {}) do
                if not pool[keyId] then pool[keyId] = key end
              end
            end
          end
          for keyId, _ in pairs(pool) do table.insert(ids, keyId) end
          table.sort(ids)
          for _, keyId in ipairs(ids) do
            if redis.call("HSETNX", KEYS[lastDevice + 1], keyId, "1") == 1 then
              output[id] = {[keyId] = pool[keyId]}
              break
            end
          end
        end
      end
    end
  end
end
return {1, cjson.encode(output)}
`

export async function distributeKeys(actor: string, authVersion: number, origin: string, request: DistributionRequest) {
  const own = (await listRegisteredDevices(actor)).find(device => device.deviceId === request.senderDeviceId && device.revokedAt === null)
  if (!own || !verifyDistributionRequest(origin, actor, authVersion, request, own.ed25519)) return { status: 0, body: {} }
  const target = request.targetAccountId
  const ids = request.action === "claim" ? [request.targetDeviceId] :
    (await listRegisteredDevices(target)).filter(device => device.revokedAt === null).slice(0, 10).map(device => device.deviceId)
  const keys = ["user:" + actor, "user:" + target, registry(actor), registry(target),
    "user:" + actor + ":friends", "user:" + target + ":friends",
    "e2ee:distribution-nonce:" + digest(JSON.stringify([actor, own.deviceId, request.nonce])),
    ...ids.map(id => bundleKey(target, id))]
  if (request.action === "claim") keys.push(consumedKey(target, request.targetDeviceId), "e2ee:refill-keys:" + digest(JSON.stringify([target, request.targetDeviceId])))
  keys.push(friendshipGenerationKey(actor,target))
  const [status, raw] = await db.eval(distributeKeysAtomic, keys,
    [actor, target, String(authVersion), own.deviceId, own.ed25519, own.curve25519, request.action, ...ids, String(request.timestamp), request.generation]) as [number | string, unknown]
  const payload = typeof raw === "string" ? JSON.parse(raw) : raw
  if (Number(status) !== 1) return { status: Number(status), body: {} }
  const matrixUser = matrixUserForAccount(origin, target)
  return { status: 1, body: request.action === "query" ?
    { device_keys: { [matrixUser]: payload }, failures: {} } :
    { one_time_keys: { [matrixUser]: payload }, failures: {} } }
}
