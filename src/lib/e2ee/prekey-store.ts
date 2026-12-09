import { createHash } from "node:crypto"
import { db } from "../db"
import { canonicalInitialKeyUpload, canonicalRefillUpload, matrixUserForAccount, verifyInitialKeyUpload, verifyRefillUpload, type InitialKeyUpload, type RefillUpload } from "./prekey-policy"
import { listRegisteredDevices } from "./device-store"

const digest = (value: string) => createHash("sha256").update(value).digest("hex")

// Initial publication remains immutable. Identical retries report remaining
// unclaimed one-time keys; claims never mutate or resurrect the signed bundle.
const publishInitialKeysAtomic = `
-- chatplus-e2ee-initial-prekeys-v1
local accountRaw = redis.call("GET", KEYS[1])
local deviceRaw = redis.call("HGET", KEYS[2], ARGV[3])
if not accountRaw or not deviceRaw then return 0 end
local account = cjson.decode(accountRaw)
local device = cjson.decode(deviceRaw)
if account.id ~= ARGV[1] or (account.suspendedAt and account.suspendedAt ~= cjson.null) or tonumber((account.auth or {}).sessionVersion or 0) ~= tonumber(ARGV[2]) then return 0 end
if device.deviceId ~= ARGV[3] or device.ed25519 ~= ARGV[4] or device.curve25519 ~= ARGV[5] or (device.revokedAt and device.revokedAt ~= cjson.null) then return 0 end
local existing = redis.call("GET", KEYS[3])
if existing and existing ~= ARGV[6] then return -1 end
if not existing then redis.call("SET", KEYS[3], ARGV[6]) end
local bundle = cjson.decode(ARGV[6])
local remaining = 0
for id, _ in pairs(bundle.one_time_keys or {}) do
  if redis.call("HEXISTS", KEYS[4], id) == 0 then remaining = remaining + 1 end
end
if KEYS[5] then
  local refill = redis.call("GET", KEYS[5])
  if refill then
    for id, _ in pairs(cjson.decode(refill).one_time_keys or {}) do
      if redis.call("HEXISTS", KEYS[4], id) == 0 then remaining = remaining + 1 end
    end
  end
end
return remaining + 1
`

export async function publishInitialKeys(accountId: string, authVersion: number, origin: string, bundle: InitialKeyUpload) {
  const id = bundle.device_keys.device_id
  const identity = (await listRegisteredDevices(accountId)).find(device => device.deviceId === id)
  if (!identity || !verifyInitialKeyUpload(bundle, identity, matrixUserForAccount(origin, accountId))) return 0
  return Number(await db.eval(publishInitialKeysAtomic,
    ["user:" + accountId, "e2ee:devices:" + digest(accountId), "e2ee:initial-keys:" + digest(JSON.stringify([accountId, id])), "e2ee:claimed-prekeys:" + digest(JSON.stringify([accountId, id])), "e2ee:refill-keys:" + digest(JSON.stringify([accountId, id]))],
    [accountId, String(authVersion), id, identity.ed25519, identity.curve25519, canonicalInitialKeyUpload(bundle)]))
}

const replenishKeysAtomic = `
-- chatplus-e2ee-refill-v1
local accountRaw = redis.call("GET", KEYS[1])
local deviceRaw = redis.call("HGET", KEYS[2], ARGV[3])
if not accountRaw or not deviceRaw then return 0 end
local account = cjson.decode(accountRaw)
local device = cjson.decode(deviceRaw)
if account.id ~= ARGV[1] or (account.suspendedAt and account.suspendedAt ~= cjson.null) or tonumber((account.auth or {}).sessionVersion or 0) ~= tonumber(ARGV[2]) then return 0 end
if device.deviceId ~= ARGV[3] or (device.revokedAt and device.revokedAt ~= cjson.null) then return 0 end
local initialRaw = redis.call("GET", KEYS[3])
if not initialRaw then return -3 end
local initial = cjson.decode(initialRaw)
local refillRaw = redis.call("GET", KEYS[5])
local refill = refillRaw and cjson.decode(refillRaw) or {one_time_keys={},fallback_keys={}}
local seenIds = {}
local seenValues = {}
local history = 0
local remaining = 0
for _, pool in ipairs({initial,refill}) do
  for _, kind in ipairs({"one_time_keys","fallback_keys"}) do
    for id, item in pairs(pool[kind] or {}) do
      seenIds[id] = {kind=kind,key=item.key}
      seenValues[item.key] = id
      history = history + 1
      if kind == "one_time_keys" and redis.call("HEXISTS", KEYS[4], id) == 0 then remaining = remaining + 1 end
    end
  end
end
if ARGV[4] == "count" then return remaining + 1 end
if device.ed25519 ~= ARGV[5] or device.curve25519 ~= ARGV[6] then return 0 end
local upload = cjson.decode(ARGV[7])
local added = {}
local newCount = 0
for _, kind in ipairs({"one_time_keys","fallback_keys"}) do
  for id, item in pairs(upload[kind] or {}) do
    local previous = seenIds[id]
    if previous then
      if previous.kind ~= kind or previous.key ~= item.key then return -1 end
      -- Identical retry is a no-op, including keys already consumed.
    else
      if seenValues[item.key] or redis.call("HEXISTS", KEYS[4], id) == 1 then return -1 end
      seenIds[id] = {kind=kind,key=item.key}
      seenValues[item.key] = id
      table.insert(added,{kind=kind,id=id,item=item})
      if kind == "one_time_keys" then newCount = newCount + 1 end
    end
  end
end
if history + #added > 2048 or remaining + newCount > 100 then return -2 end
for _, item in ipairs(added) do refill[item.kind][item.id] = item.item end
if #added > 0 then redis.call("SET", KEYS[5], cjson.encode(refill)) end
return remaining + newCount + 1
`

function keyspace(accountId: string, deviceId: string) {
  const id = digest(JSON.stringify([accountId, deviceId]))
  return ["user:" + accountId, "e2ee:devices:" + digest(accountId), "e2ee:initial-keys:" + id, "e2ee:claimed-prekeys:" + id, "e2ee:refill-keys:" + id]
}

export async function readPrekeyCount(accountId: string, authVersion: number, deviceId: string) {
  return Number(await db.eval(replenishKeysAtomic, keyspace(accountId, deviceId), [accountId, String(authVersion), deviceId, "count"]))
}
export async function replenishKeys(accountId: string, authVersion: number, origin: string, deviceId: string, upload: RefillUpload) {
  const identity = (await listRegisteredDevices(accountId)).find(device => device.deviceId === deviceId)
  if (!identity || !verifyRefillUpload(upload, identity, matrixUserForAccount(origin, accountId))) return 0
  return Number(await db.eval(replenishKeysAtomic, keyspace(accountId, deviceId), [accountId, String(authVersion), deviceId, "refill", identity.ed25519, identity.curve25519, canonicalRefillUpload(upload)]))
}
