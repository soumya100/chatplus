import { createHash, createPublicKey, verify } from "node:crypto"
import { z } from "zod"

const key = z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/)
const signature = z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]$/)
const signatures = z.record(z.string(), z.record(z.string(), signature))
const deviceKeys = z.object({
  algorithms: z.array(z.enum(["m.olm.v1.curve25519-aes-sha2", "m.megolm.v1.aes-sha2"])).length(2),
  device_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  keys: z.record(z.string(), key),
  signatures,
  user_id: z.string().max(255),
}).strict()
const oneTimeKey = z.object({ key, signatures }).strict()
const fallbackKey = z.object({ key, fallback: z.literal(true), signatures }).strict()
const keyId = z.string().regex(/^signed_curve25519:[A-Za-z0-9+/=_-]{1,64}$/)
export const initialKeyUploadSchema = z.object({
  device_keys: deviceKeys,
  one_time_keys: z.record(keyId, oneTimeKey),
  fallback_keys: z.record(keyId, fallbackKey).optional(),
}).strict().refine(bundle => Object.keys(bundle.one_time_keys).length > 0 &&
  Object.keys(bundle.one_time_keys).length <= 100 &&
  Object.keys(bundle.fallback_keys || {}).length <= 1, "Invalid prekey count")
export type InitialKeyUpload = z.infer<typeof initialKeyUploadSchema>
type RegistryIdentity = { deviceId: string; ed25519: string; curve25519: string; revokedAt: number | null }

export function matrixUserForAccount(origin: string, accountId: string) {
  return "@u_" + createHash("sha256").update(JSON.stringify([origin, accountId])).digest("hex") + ":chatplus.invalid"
}

// Matrix canonical JSON for the bounded signed structures accepted here.
// Only strings, booleans, arrays and objects occur; all object keys are
// validated ASCII protocol fields, user IDs or key IDs.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]"
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    return "{" + Object.keys(record).sort().map(k => JSON.stringify(k) + ":" + canonical(record[k])).join(",") + "}"
  }
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value)
  throw new Error("Invalid signed value")
}

export function verifyInitialKeyUpload(bundle: InitialKeyUpload, identity: RegistryIdentity, matrixUser: string): boolean {
  try {
    if (identity.revokedAt !== null) return false
    const device = bundle.device_keys
    const signingId = "ed25519:" + identity.deviceId
    const exchangeId = "curve25519:" + identity.deviceId
    if (device.user_id !== matrixUser || device.device_id !== identity.deviceId ||
        new Set(device.algorithms).size !== 2 || Object.keys(device.keys).length !== 2 ||
        device.keys[signingId] !== identity.ed25519 || device.keys[exchangeId] !== identity.curve25519) return false
    const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(identity.ed25519, "base64").toString("base64url") }, format: "jwk" })
    function signed(value: { signatures: Record<string, Record<string, string>> }) {
      const { signatures: sigs, ...payload } = value
      const signer = sigs[matrixUser]
      if (Object.keys(sigs).length !== 1 || !signer || Object.keys(signer).length !== 1 || !signer[signingId]) return false
      return verify(null, Buffer.from(canonical(payload), "utf8"), pub, Buffer.from(signer[signingId], "base64"))
    }
    const fallback = bundle.fallback_keys || {}
    const keys = [...Object.values(bundle.one_time_keys), ...Object.values(fallback)]
    if (Object.keys(fallback).some(id => Object.hasOwn(bundle.one_time_keys, id)) ||
        new Set(keys.map(k => k.key)).size !== keys.length ||
        keys.some(k => k.key === identity.curve25519)) return false
    return signed(device) && keys.every(signed)
  } catch { return false }
}
export function canonicalInitialKeyUpload(bundle: InitialKeyUpload) { return canonical(bundle) }


// Replenishment contains only signed public keys; the original device bundle
// is immutable. Fallback keys may be retained for SDK acknowledgement, but
// are never returned by the key-distribution endpoint.
export const refillUploadSchema = z.object({
  one_time_keys: z.record(keyId, oneTimeKey).optional(),
  fallback_keys: z.record(keyId, fallbackKey).optional(),
}).strict().refine(bundle => {
  const count = Object.keys(bundle.one_time_keys || {}).length
  const fallbackCount = Object.keys(bundle.fallback_keys || {}).length
  return count + fallbackCount > 0 && count <= 100 && fallbackCount <= 1
}, "Invalid replenishment count")
export const refillRequestSchema = z.object({
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  upload: refillUploadSchema,
}).strict()
export type RefillUpload = z.infer<typeof refillUploadSchema>

export function verifyRefillUpload(bundle: RefillUpload, identity: RegistryIdentity, matrixUser: string): boolean {
  try {
    if (identity.revokedAt !== null) return false
    const signingId = "ed25519:" + identity.deviceId
    const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(identity.ed25519, "base64").toString("base64url") }, format: "jwk" })
    const oneTime = bundle.one_time_keys || {}
    const fallback = bundle.fallback_keys || {}
    const keys = [...Object.values(oneTime), ...Object.values(fallback)]
    if (!keys.length || Object.keys(fallback).some(id => Object.hasOwn(oneTime, id)) ||
        new Set(keys.map(k => k.key)).size !== keys.length || keys.some(k => k.key === identity.curve25519)) return false
    return keys.every(value => {
      const { signatures: sigs, ...payload } = value
      const signer = sigs[matrixUser]
      return Object.keys(sigs).length === 1 && Boolean(signer) && Object.keys(signer).length === 1 && Boolean(signer[signingId]) &&
        verify(null, Buffer.from(canonical(payload), "utf8"), pub, Buffer.from(signer[signingId], "base64"))
    })
  } catch { return false }
}
export function canonicalRefillUpload(bundle: RefillUpload) { return canonical(bundle) }
