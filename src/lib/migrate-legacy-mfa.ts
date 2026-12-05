import { db } from "@/lib/db"
import { decryptTotpSecret as decryptLegacy } from "@/lib/authenticator"
import { encryptTotpSecret } from "@/lib/totp"

// Invoke only after primary authentication, or from a controlled migration job.
// Legacy recovery hashes retain their original format and must not be rehashed.
const migrate = `
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local user = cjson.decode(raw)
if user.id ~= ARGV[1] or user.suspendedAt then return 0 end
if type(user.auth) ~= "table" or type(user.auth.totp) ~= "table" then return 0 end
if user.auth.totp.enabled ~= true or user.auth.totp.encryptedSecret ~= ARGV[2] then return 0 end
if (tonumber(user.auth.sessionVersion) or 0) ~= tonumber(ARGV[3]) then return 0 end
if type(user.security) == "table" and user.security.twoFactorEnabled then return -1 end
local hashes = redis.call("SMEMBERS", KEYS[2])
user.security = user.security or {}
user.security.twoFactorEnabled = true
user.security.totpSecretEncrypted = ARGV[4]
user.security.totpEnabledAt = user.auth.totp.enabledAt or tonumber(ARGV[5])
user.security.lastTotpCounter = tonumber(ARGV[6])
user.security.recoveryCodeHashes = {}
user.security.legacyRecoveryCodeHashes = hashes
user.auth.totp = nil
user.auth.sessionVersion = (tonumber(user.auth.sessionVersion) or 0) + 1
redis.call("SET", KEYS[1], cjson.encode(user))
redis.call("DEL", KEYS[2])
return 1
`

export async function migrateLegacyMfa(userId: string, user: Record<string, any>): Promise<boolean> {
  const legacy = user.auth?.totp
  if (user.id !== userId || user.suspendedAt || !legacy?.enabled || user.security?.twoFactorEnabled) return false
  if (typeof legacy.encryptedSecret !== "string") return false
  const secret = decryptLegacy(legacy.encryptedSecret)
  const encrypted = encryptTotpSecret(secret)
  const now = Date.now()
  // Conservatively block all counters in the current drift window.
  const counter = Math.floor(now / 30000) + 1
  const result = await db.eval(migrate, [`user:${userId}`, `auth:totp:recovery:${userId}`], [
    userId, legacy.encryptedSecret, String(Number(user.auth?.sessionVersion || 0)),
    encrypted, String(now), String(counter),
  ])
  return Number(result) === 1
}
