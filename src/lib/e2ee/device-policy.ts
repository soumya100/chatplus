import { createPublicKey, verify } from "node:crypto"
import { z } from "zod"

export const DEVICE_CHALLENGE_TTL = 120
export const MAX_DEVICE_REGISTRATIONS = 64
export const MAX_ACTIVE_DEVICES = 10
const b64 = (size: number) => z.string().regex(/^[A-Za-z0-9+/]+$/).refine(value => {
  const bytes = Buffer.from(value, "base64")
  return bytes.length === size && bytes.toString("base64").replace(/=+$/, "") === value
}, "Invalid canonical public key or signature")
export const deviceIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
export const devicePublicSchema = z.object({
  deviceId: deviceIdSchema,
  name: z.string().trim().min(1).max(64),
  ed25519: b64(32),
  curve25519: b64(32),
}).strict()
export const deviceRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("challenge"), device: devicePublicSchema }).strict(),
  z.object({ action: z.literal("register"), challengeId: z.string().regex(/^[a-f0-9]{64}$/), signature: b64(64) }).strict(),
  z.object({ action: z.literal("revoke"), deviceId: deviceIdSchema }).strict(),
])
export type DevicePublic = z.infer<typeof devicePublicSchema>
export type DeviceChallenge = { userId: string; authVersion: number; origin: string; challengeId: string; device: DevicePublic; expiresAt: number }

export function deviceRegistryOrigin() {
  if (process.env.E2EE_DEVICE_REGISTRY_ENABLED !== "true") return null
  const configured = process.env.NEXTAUTH_URL
  if (!configured) throw new Error("Missing canonical origin")
  const url = new URL(configured)
  if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "localhost"))) throw new Error("Invalid canonical origin")
  return url.origin
}

export function recentDeviceSession(user: { id?: string; mfaPending?: boolean; authenticatedAt?: number; authVersion?: number } | undefined, now = Date.now()) {
  const age = now - Number(user?.authenticatedAt || 0)
  return Boolean(user?.id && !user.mfaPending && Number.isSafeInteger(user.authVersion) && Number(user.authVersion) >= 0 && Number.isFinite(age) && age >= 0 && age <= 600_000)
}

// A registration proof is not peer/device verification. It proves possession
// of the claimed Ed25519 signing key for this account-bound challenge only.
export function registrationStatement(challenge: DeviceChallenge) {
  return JSON.stringify(["chatplus-e2ee-device-registration-v1", challenge.origin, challenge.userId,
    challenge.authVersion, challenge.challengeId, challenge.device.deviceId, challenge.device.name,
    challenge.device.ed25519, challenge.device.curve25519, challenge.expiresAt])
}
export function verifyDeviceRegistration(challenge: DeviceChallenge, signature: string) {
  try {
    const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(challenge.device.ed25519, "base64").toString("base64url") }, format: "jwk" })
    return verify(null, Buffer.from(registrationStatement(challenge), "utf8"), publicKey, Buffer.from(signature, "base64"))
  } catch { return false }
}
