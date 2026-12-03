import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "crypto"

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
const STEP_SECONDS = 30
const CODE_DIGITS = 6

function encryptionKey(): Buffer {
  const value = process.env.AUTH_ENCRYPTION_KEY || ""
  if (!/^[a-f0-9]{64}$/i.test(value)) {
    throw new Error("AUTH_ENCRYPTION_KEY must be a 32-byte hexadecimal key")
  }
  return Buffer.from(value, "hex")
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
      output += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) output += BASE32[(value << (5 - bits)) & 31]
  return output
}

function decodeBase32(input: string): Buffer {
  const normalized = input.toUpperCase().replace(/=+$/g, "").replace(/\s/g, "")
  if (!normalized || /[^A-Z2-7]/.test(normalized)) throw new Error("Invalid TOTP secret")
  let bits = 0
  let value = 0
  const output: number[] = []
  for (const char of normalized) {
    value = (value << 5) | BASE32.indexOf(char)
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
  const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  return [iv, tag, encrypted].map(part => part.toString("base64url")).join(".")
}

export function decryptTotpSecret(payload: string): string {
  const [ivPart, tagPart, encryptedPart, extra] = payload.split(".")
  if (!ivPart || !tagPart || !encryptedPart || extra) throw new Error("Invalid encrypted TOTP secret")
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivPart, "base64url"))
  decipher.setAuthTag(Buffer.from(tagPart, "base64url"))
  return Buffer.concat([decipher.update(Buffer.from(encryptedPart, "base64url")), decipher.final()]).toString("utf8")
}

function totpAt(secret: string, counter: number): string {
  const message = Buffer.alloc(8)
  message.writeBigUInt64BE(BigInt(counter))
  const digest = createHmac("sha1", decodeBase32(secret)).update(message).digest()
  const offset = digest[digest.length - 1] & 0x0f
  const binary = ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff)
  return String(binary % (10 ** CODE_DIGITS)).padStart(CODE_DIGITS, "0")
}

/** Returns the matching time counter, or null. Allows one 30-second clock-skew step. */
export function verifyTotp(secret: string, code: string, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null
  const current = Math.floor(now / 1000 / STEP_SECONDS)
  const submitted = Buffer.from(code)
  for (const counter of [current - 1, current, current + 1]) {
    if (counter < 0) continue
    const expected = Buffer.from(totpAt(secret, counter))
    if (expected.length === submitted.length && timingSafeEqual(expected, submitted)) return counter
  }
  return null
}

export function totpProvisioningUri(secret: string, email: string): string {
  const label = encodeURIComponent(`Chat+:${email}`)
  const issuer = encodeURIComponent("Chat+")
  return `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`
}
