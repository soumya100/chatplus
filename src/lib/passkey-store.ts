import { createHash, randomBytes } from "node:crypto"
import { db } from "./db"
import { PASSKEY_TICKET_TTL } from "./passkey-policy"

export type StoredPasskey = {
  id: string
  userId: string
  userHandle: string
  publicKey: string
  counter: number
  name: string
  origin: string
  createdAt: number
  lastUsedAt: number | null
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex")
const credentialKey = (id: string) => "passkey:credential:" + digest(id)
const userKey = (id: string) => "passkey:user:" + id
const ticketKey = (ticket: string) => "passkey:ticket:" + digest(ticket)
function decode<T>(raw: unknown): T | null {
  return raw == null ? null : typeof raw === "string" ? JSON.parse(raw) as T : raw as T
}

export async function getPasskey(id: string): Promise<StoredPasskey | null> {
  if (typeof id !== "string" || id.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(id)) return null
  const record = decode<StoredPasskey>(await db.get(credentialKey(id)))
  return record?.id === id ? record : null
}

export async function listPasskeys(userId: string, origin: string) {
  const ids = await db.smembers(userKey(userId)) as string[]
  const records = await Promise.all(ids.map(getPasskey))
  return records.filter((record): record is StoredPasskey => Boolean(record && record.userId === userId && record.origin === origin))
}

export async function insertPasskey(record: StoredPasskey, authVersion: number) {
  const result = await db.eval(`
local rawUser = redis.call("GET", KEYS[3])
if not rawUser then return 0 end
local user = cjson.decode(rawUser)
if user.id ~= ARGV[3] or (user.suspendedAt and user.suspendedAt ~= cjson.null) then return 0 end
if tonumber((user.auth or {}).sessionVersion or 0) ~= tonumber(ARGV[4]) then return 0 end
if redis.call("EXISTS", KEYS[1]) == 1 or redis.call("SCARD", KEYS[2]) >= 20 then return 0 end
redis.call("SET", KEYS[1], ARGV[1])
redis.call("SADD", KEYS[2], ARGV[2])
return 1
`, [credentialKey(record.id), userKey(record.userId), "user:" + record.userId], [JSON.stringify(record), record.id, record.userId, String(authVersion)])
  return Number(result) === 1
}

export async function modifyPasskey(id: string, userId: string, origin: string, name: string | null) {
  if (!(await getPasskey(id))) return false
  const result = await db.eval(`
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local credential = cjson.decode(raw)
if credential.userId ~= ARGV[1] or credential.origin ~= ARGV[2] or credential.id ~= ARGV[3] then return 0 end
if ARGV[4] == "" then
  redis.call("DEL", KEYS[1])
  redis.call("SREM", KEYS[2], ARGV[3])
else
  credential.name = ARGV[4]
  redis.call("SET", KEYS[1], cjson.encode(credential))
end
return 1
`, [credentialKey(id), userKey(userId)], [userId, origin, id, name ?? ""])
  return Number(result) === 1
}

// Compare-and-set the verified counter and issue the ticket in one transaction.
// Concurrent revocation or a changed credential invalidates verification.
export async function issuePasskeyTicket(record: StoredPasskey, newCounter: number, authVersion: number) {
  const ticket = randomBytes(32).toString("hex")
  const result = await db.eval(`
local raw = redis.call("GET", KEYS[1])
local rawUser = redis.call("GET", KEYS[3])
if not raw or not rawUser then return 0 end
local credential = cjson.decode(raw)
local user = cjson.decode(rawUser)
if credential.userId ~= ARGV[1] or credential.publicKey ~= ARGV[2] or credential.origin ~= ARGV[3] or tonumber(credential.counter) ~= tonumber(ARGV[4]) then return 0 end
if user.id ~= ARGV[1] or (user.suspendedAt and user.suspendedAt ~= cjson.null) or tonumber((user.auth or {}).sessionVersion or 0) ~= tonumber(ARGV[8]) then return 0 end
credential.counter = tonumber(ARGV[5])
credential.lastUsedAt = tonumber(ARGV[6])
redis.call("SET", KEYS[1], cjson.encode(credential))
redis.call("SET", KEYS[2], ARGV[7], "EX", tonumber(ARGV[9]))
return 1
`, [credentialKey(record.id), ticketKey(ticket), "user:" + record.userId], [record.userId, record.publicKey, record.origin, String(record.counter), String(newCounter), String(Date.now()), JSON.stringify({ userId: record.userId, credentialId: record.id, origin: record.origin, authVersion }), String(authVersion), String(PASSKEY_TICKET_TTL)])
  if (Number(result) !== 1) throw new Error("Passkey changed during verification")
  return ticket
}

export async function consumePasskeyTicket(ticket: unknown, origin: string) {
  if (typeof ticket !== "string" || !/^[a-f0-9]{64}$/.test(ticket)) return null
  const record = decode<{ userId: string; credentialId: string; origin: string; authVersion: number }>(await db.eval(`
local raw = redis.call("GET", KEYS[1])
if not raw then return false end
redis.call("DEL", KEYS[1])
return raw
`, [ticketKey(ticket)], []))
  if (!record || record.origin !== origin) return null
  const credential = await getPasskey(record.credentialId)
  if (!credential || credential.userId !== record.userId || credential.origin !== origin) return null
  return record
}
