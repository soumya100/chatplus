import { createHash, randomBytes } from "node:crypto"
import { db } from "./db"

export const PASSKEY_CHALLENGE_TTL = 120
export const PASSKEY_TICKET_TTL = 60

export function passkeyPolicy() {
  if (process.env.PASSKEYS_ENABLED !== "true") throw new Error("Passkeys are unavailable")
  const configured = process.env.PASSKEY_ORIGIN
  if (!configured) throw new Error("Passkey origin is not configured")
  const url = new URL(configured)
  if (url.origin !== configured || (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "localhost"))) {
    throw new Error("Invalid passkey origin")
  }
  // Use the exact configured hostname, never a request-controlled Host header.
  return { origin: url.origin, rpID: url.hostname, rpName: "ChatPlus" }
}

export function requirePasskeyOrigin(request: Request) {
  const policy = passkeyPolicy()
  if (request.headers.get("origin") !== policy.origin) throw new Error("Invalid request origin")
  return policy
}

type Challenge = { purpose: "register" | "login"; challenge: string; userId?: string; authVersion?: number; origin: string }

export async function storePasskeyChallenge(record: Challenge) {
  const id = randomBytes(32).toString("hex")
  const key = createHash("sha256").update(id).digest("hex")
  const stored = await db.set("passkey:challenge:" + key, JSON.stringify(record), { ex: PASSKEY_CHALLENGE_TTL, nx: true })
  if (!stored) throw new Error("Unable to create challenge")
  return id
}

const consume = `
local raw = redis.call("GET", KEYS[1])
if not raw then return false end
redis.call("DEL", KEYS[1])
return raw
`

export async function consumePasskeyChallenge(id: unknown, purpose: Challenge["purpose"], origin: string, userId?: string): Promise<Challenge> {
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid challenge")
  const key = createHash("sha256").update(id).digest("hex")
  const raw = await db.eval(consume, ["passkey:challenge:" + key], []) as string | Challenge | null
  if (!raw) throw new Error("Challenge expired")
  const record = typeof raw === "string" ? JSON.parse(raw) as Challenge : raw
  if (record.purpose !== purpose || record.origin !== origin || record.userId !== userId) throw new Error("Invalid challenge")
  return record
}

export function requireRecentPasskeySession(user: { id?: string; mfaPending?: boolean; authenticatedAt?: number } | undefined) {
  const age = Date.now() - Number(user?.authenticatedAt || 0)
  if (!user?.id || user.mfaPending || !Number.isFinite(age) || age < 0 || age > 600000) throw new Error("Sign in again to manage passkeys")
  return user.id
}
