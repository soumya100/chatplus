import { createHash, randomBytes } from "node:crypto"
import { db } from "../db"
import { DEVICE_CHALLENGE_TTL, MAX_ACTIVE_DEVICES, MAX_DEVICE_REGISTRATIONS, registrationStatement, verifyDeviceRegistration, type DeviceChallenge, type DevicePublic } from "./device-policy"

export type RegisteredDevice = DevicePublic & { createdAt: number; revokedAt: number | null; trust: "unverified" }
const digest = (value: string) => createHash("sha256").update(value).digest("hex")
const registryKey = (userId: string) => "e2ee:devices:" + digest(userId)
const challengeKey = (userId: string, id: string) => "e2ee:challenge:" + digest(JSON.stringify([userId, id]))
function decode<T>(raw: unknown): T | null { return raw == null ? null : typeof raw === "string" ? JSON.parse(raw) as T : raw as T }

const registerDeviceAtomic = `
-- chatplus-e2ee-device-register-v1
local challengeRaw = redis.call("GET", KEYS[1])
local accountRaw = redis.call("GET", KEYS[3])
if not challengeRaw or not accountRaw then return 0 end
local challenge = cjson.decode(challengeRaw)
local account = cjson.decode(accountRaw)
if account.id ~= ARGV[1] or (account.suspendedAt and account.suspendedAt ~= cjson.null) or tonumber((account.auth or {}).sessionVersion or 0) ~= tonumber(ARGV[2]) then return 0 end
if challenge.userId ~= ARGV[1] or tonumber(challenge.authVersion) ~= tonumber(ARGV[2]) or challenge.challengeId ~= ARGV[3] or challenge.origin ~= ARGV[4] or tonumber(challenge.expiresAt) < tonumber(ARGV[5]) then return 0 end
local record = cjson.decode(ARGV[6])
if challenge.device.deviceId ~= record.deviceId or challenge.device.name ~= record.name or challenge.device.ed25519 ~= record.ed25519 or challenge.device.curve25519 ~= record.curve25519 then return 0 end
-- Single use even for an already registered/revoked device.
redis.call("DEL", KEYS[1])
if redis.call("HEXISTS", KEYS[2], record.deviceId) == 1 then return -1 end
if redis.call("HLEN", KEYS[2]) >= tonumber(ARGV[7]) then return -2 end
local active = 0
for _, raw in ipairs(redis.call("HVALS", KEYS[2])) do
  local current = cjson.decode(raw)
  if current.ed25519 == record.ed25519 or current.curve25519 == record.curve25519 then return -1 end
  if not current.revokedAt or current.revokedAt == cjson.null then active = active + 1 end
end
if active >= tonumber(ARGV[8]) then return -2 end
redis.call("HSET", KEYS[2], record.deviceId, ARGV[6])
return 1
`

const revokeDeviceAtomic = `
-- chatplus-e2ee-device-revoke-v1
local accountRaw = redis.call("GET", KEYS[2])
if not accountRaw then return 0 end
local account = cjson.decode(accountRaw)
if account.id ~= ARGV[1] or (account.suspendedAt and account.suspendedAt ~= cjson.null) or tonumber((account.auth or {}).sessionVersion or 0) ~= tonumber(ARGV[2]) then return 0 end
local raw = redis.call("HGET", KEYS[1], ARGV[3])
if not raw then return 0 end
local record = cjson.decode(raw)
if not record.revokedAt or record.revokedAt == cjson.null then
  record.revokedAt = tonumber(ARGV[4])
  redis.call("HSET", KEYS[1], ARGV[3], cjson.encode(record))
end
return 1
`

export async function listRegisteredDevices(userId: string) {
  const values = await db.hgetall<Record<string, unknown>>(registryKey(userId))
  return Object.values(values || {}).map(raw => decode<RegisteredDevice>(raw)).filter((v): v is RegisteredDevice => v !== null)
}
export async function issueDeviceChallenge(userId: string, authVersion: number, origin: string, device: DevicePublic) {
  const challenge: DeviceChallenge = { userId, authVersion, origin, device, challengeId: randomBytes(32).toString("hex"), expiresAt: Date.now() + DEVICE_CHALLENGE_TTL * 1000 }
  const stored = await db.set(challengeKey(userId, challenge.challengeId), JSON.stringify(challenge), { ex: DEVICE_CHALLENGE_TTL, nx: true })
  if (!stored) throw new Error("Unable to create device challenge")
  return { challengeId: challenge.challengeId, statement: registrationStatement(challenge), expiresAt: challenge.expiresAt }
}
export async function registerDevice(userId: string, authVersion: number, origin: string, challengeId: string, signature: string) {
  const key = challengeKey(userId, challengeId)
  const challenge = decode<DeviceChallenge>(await db.get(key))
  const now = Date.now()
  if (!challenge || challenge.userId !== userId || challenge.authVersion !== authVersion || challenge.origin !== origin || challenge.challengeId !== challengeId || challenge.expiresAt < now || !verifyDeviceRegistration(challenge, signature)) return 0
  const record: RegisteredDevice = { ...challenge.device, createdAt: now, revokedAt: null, trust: "unverified" }
  return Number(await db.eval(registerDeviceAtomic, [key, registryKey(userId), "user:" + userId], [userId, String(authVersion), challengeId, origin, String(now), JSON.stringify(record), String(MAX_DEVICE_REGISTRATIONS), String(MAX_ACTIVE_DEVICES)]))
}
export async function revokeDevice(userId: string, authVersion: number, deviceId: string) {
  return Number(await db.eval(revokeDeviceAtomic, [registryKey(userId), "user:" + userId], [userId, String(authVersion), deviceId, String(Date.now())])) === 1
}
