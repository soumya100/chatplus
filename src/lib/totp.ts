import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "crypto"
import { db } from "@/lib/db"

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
const TOTP_PERIOD_SECONDS = 30
const TOTP_DIGITS = 6

function encryptionKey(): Buffer {
  const configured = process.env.CHATPLUS_TOTP_ENCRYPTION_KEY || ""
  if (!/^[a-f0-9]{64}$/i.test(configured)) {
    throw new Error("CHATPLUS_TOTP_ENCRYPTION_KEY must be a 64-character hex-encoded key")
  }
  return Buffer.from(configured, "hex")
}

export function generateTotpSecret(): string {
  const bytes = randomBytes(20)
  let bits = 0
  let value = 0
  let output = ""
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  return output
}

function decodeBase32(input: string): Buffer {
  const normalized = input.toUpperCase().replace(/=+$/g, "").replace(/\s/g, "")
  let bits = 0
  let value = 0
  const output: number[] = []
  for (const character of normalized) {
    const index = BASE32_ALPHABET.indexOf(character)
    if (index < 0) throw new Error("Invalid TOTP secret")
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(output)
}

export function encryptTotpSecret(secret: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv)
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()])
  return [iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(".")
}

export function decryptTotpSecret(encrypted: string): string {
  const parts = encrypted.split(".")
  if (parts.length !== 3) throw new Error("Invalid encrypted TOTP secret")
  const [iv, tag, ciphertext] = parts.map(part => {
    const bytes = Buffer.from(part, "base64url")
    if (!bytes.length || bytes.toString("base64url") !== part) throw new Error("Invalid encrypted TOTP secret")
    return bytes
  })
  if (iv.length !== 12 || tag.length !== 16) throw new Error("Invalid encrypted TOTP secret")
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), iv, { authTagLength: 16 })
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8")
}

function totpAt(secret: string, counter: number): string {
  const counterBuffer = Buffer.alloc(8)
  counterBuffer.writeBigUInt64BE(BigInt(counter))
  const digest = createHmac("sha1", decodeBase32(secret)).update(counterBuffer).digest()
  const offset = digest[digest.length - 1] & 0x0f
  const binary = ((digest[offset] & 0x7f) << 24) | ((digest[offset + 1] & 0xff) << 16) | ((digest[offset + 2] & 0xff) << 8) | (digest[offset + 3] & 0xff)
  return String(binary % (10 ** TOTP_DIGITS)).padStart(TOTP_DIGITS, "0")
}

export function getMatchingTotpCounter(secret: string, submittedCode: string, now = Date.now()): number | null {
  const code = submittedCode.replace(/\s/g, "")
  if (!/^\d{6}$/.test(code)) return null
  const counter = Math.floor(now / 1000 / TOTP_PERIOD_SECONDS)
  const submitted = Buffer.from(code)
  // Prefer the newest matching step if a six-digit collision occurs in the drift window.
  for (const drift of [1, 0, -1]) {
    const expected = Buffer.from(totpAt(secret, counter + drift))
    if (timingSafeEqual(submitted, expected)) return counter + drift
  }
  return null
}

export function verifyTotp(secret: string, submittedCode: string, now = Date.now()): boolean {
  return getMatchingTotpCounter(secret, submittedCode, now) !== null
}

export function createTotpUri(secret: string, email: string): string {
  const label = encodeURIComponent(`Chat+:${email}`)
  const query = new URLSearchParams({
    secret,
    issuer: "Chat+",
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  })
  return `otpauth://totp/${label}?${query.toString()}`
}

export function generateRecoveryCodes(count = 10): string[] {
  return Array.from({ length: count }, () => {
    const raw = randomBytes(8).toString("hex").toUpperCase()
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12)}`
  })
}

export function hashRecoveryCode(code: string): string {
  return createHash("sha256").update(code.replace(/[^a-f0-9]/gi, "").toUpperCase()).digest("hex")
}

const consumeTotpCounterScript = `
-- consume-chatplus-totp-counter-v1
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local user = cjson.decode(raw)
if user.id ~= ARGV[4] or user.suspendedAt then return 0 end
if type(user.security) ~= "table" or user.security.twoFactorEnabled ~= true then return 0 end
if user.security.totpSecretEncrypted ~= ARGV[2] then return 0 end
local version = 0
if type(user.auth) == "table" then version = tonumber(user.auth.sessionVersion) or 0 end
if version ~= tonumber(ARGV[3]) then return 0 end
if #KEYS > 1 and redis.call("GET", KEYS[2]) ~= ARGV[4] then return 0 end
local previous = tonumber(user.security.lastTotpCounter or -1) or -1
local candidate = tonumber(ARGV[1])
if not candidate or candidate <= previous then return 0 end
user.security.lastTotpCounter = candidate
if ARGV[6] == "disable" then
  user.security.twoFactorEnabled = nil
  user.security.totpSecretEncrypted = nil
  user.security.totpEnabledAt = nil
  user.security.lastTotpCounter = nil
  user.security.recoveryCodeHashes = nil
  user.security.legacyRecoveryCodeHashes = nil
  user.auth = user.auth or {}
  user.auth.sessionVersion = version + 1
end
redis.call("SET", KEYS[1], cjson.encode(user))
if #KEYS > 1 then redis.call("DEL", KEYS[2]) end
return 1
`

const consumeRecoveryCodeScript = `
-- consume-chatplus-recovery-code-v1
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local user = cjson.decode(raw)
if user.id ~= ARGV[4] or user.suspendedAt then return 0 end
if type(user.security) ~= "table" or user.security.twoFactorEnabled ~= true then return 0 end
if user.security.totpSecretEncrypted ~= ARGV[2] then return 0 end
local version = 0
if type(user.auth) == "table" then version = tonumber(user.auth.sessionVersion) or 0 end
if version ~= tonumber(ARGV[3]) then return 0 end
if #KEYS > 1 and redis.call("GET", KEYS[2]) ~= ARGV[4] then return 0 end
for _, field in ipairs({"recoveryCodeHashes", "legacyRecoveryCodeHashes"}) do
  local hashes = user.security[field]
  local expected = field == "recoveryCodeHashes" and ARGV[1] or ARGV[5]
  if type(hashes) == "table" and expected and expected ~= "" then
    for index, hash in ipairs(hashes) do
      if hash == expected then
        table.remove(hashes, index)
        if ARGV[6] == "disable" then
  user.security.twoFactorEnabled = nil
  user.security.totpSecretEncrypted = nil
  user.security.totpEnabledAt = nil
  user.security.lastTotpCounter = nil
  user.security.recoveryCodeHashes = nil
  user.security.legacyRecoveryCodeHashes = nil
  user.auth = user.auth or {}
  user.auth.sessionVersion = version + 1
end
redis.call("SET", KEYS[1], cjson.encode(user))
        if #KEYS > 1 then redis.call("DEL", KEYS[2]) end
        return 1
      end
    end
  end
end
return 0
`

export async function verifyUserSecondFactor(userId: string, user: Record<string, any>, code: string, challengeId?: string, disable = false): Promise<boolean> {
  const encrypted = user.security?.totpSecretEncrypted
  if (!user.security?.twoFactorEnabled || typeof encrypted !== "string" || user.id !== userId || user.suspendedAt) return false
  if (disable && challengeId) return false
  if (challengeId !== undefined && !/^[a-f0-9]{64}$/.test(challengeId)) return false
  const keys = [`user:${userId}`]
  if (challengeId) keys.push(`auth:mfa:challenge:${challengeId}`)
  const binding = [encrypted, String(Number(user.auth?.sessionVersion || 0)), userId]
  if (/^\d{6}$/.test(code)) {
    try {
      const counter = getMatchingTotpCounter(decryptTotpSecret(encrypted), code)
      if (counter === null) return false
      const result = await db.eval(consumeTotpCounterScript, keys, [String(counter), ...binding, "", disable ? "disable" : "verify"])
      return Number(result) === 1
    } catch {
      return false
    }
  }

  const normalized = code.trim()
  if (!/^(?:[a-f0-9]{16}|[a-f0-9]{4}(?:-[a-f0-9]{4}){3})$/i.test(normalized)) return false
  const hash = hashRecoveryCode(normalized)
  const legacyHash = createHash("sha256").update(`${userId}:${normalized.replace(/-/g, "").toLowerCase()}:${process.env.NEXTAUTH_SECRET || ""}`).digest("hex")
  const result = await db.eval(consumeRecoveryCodeScript, keys, [hash, ...binding, legacyHash, disable ? "disable" : "verify"])
  return Number(result) === 1
}
