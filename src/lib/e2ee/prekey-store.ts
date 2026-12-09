import { createHash } from "node:crypto"
import { db } from "../db"
import { canonicalInitialKeyUpload, matrixUserForAccount, verifyInitialKeyUpload, type InitialKeyUpload } from "./prekey-policy"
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
return remaining + 1
`

export async function publishInitialKeys(accountId: string, authVersion: number, origin: string, bundle: InitialKeyUpload) {
  const id = bundle.device_keys.device_id
  const identity = (await listRegisteredDevices(accountId)).find(device => device.deviceId === id)
  if (!identity || !verifyInitialKeyUpload(bundle, identity, matrixUserForAccount(origin, accountId))) return 0
  return Number(await db.eval(publishInitialKeysAtomic,
    ["user:" + accountId, "e2ee:devices:" + digest(accountId), "e2ee:initial-keys:" + digest(JSON.stringify([accountId, id])), "e2ee:claimed-prekeys:" + digest(JSON.stringify([accountId, id]))],
    [accountId, String(authVersion), id, identity.ed25519, identity.curve25519, canonicalInitialKeyUpload(bundle)]))
}
