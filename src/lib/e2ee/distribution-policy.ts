import { createPublicKey, verify } from "node:crypto"
import { z } from "zod"
import { deviceIdSchema } from "./device-policy"

const accountId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const proof = {
  senderDeviceId: deviceIdSchema,
  targetAccountId: accountId,
  timestamp: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  nonce: z.string().regex(/^[a-f0-9]{64}$/),
  signature: z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]$/),
}
export const distributionRequestSchema = z.discriminatedUnion("action", [
  z.object({ ...proof, action: z.literal("query") }).strict(),
  z.object({ ...proof, action: z.literal("claim"), targetDeviceId: deviceIdSchema }).strict(),
])
export type DistributionRequest = z.infer<typeof distributionRequestSchema>

export function distributionStatement(origin: string, actor: string, authVersion: number, request: Omit<DistributionRequest, "signature"> & { targetDeviceId?: string }) {
  return JSON.stringify(["chatplus-e2ee-key-distribution-v1", origin, actor, authVersion, request.action,
    request.senderDeviceId, request.targetAccountId, request.targetDeviceId || "", request.timestamp, request.nonce])
}

export function verifyDistributionRequest(origin: string, actor: string, authVersion: number, request: DistributionRequest, signingKey: string, now = Date.now()) {
  try {
    if (!Number.isSafeInteger(authVersion) || authVersion < 0 || Math.abs(now - request.timestamp) > 60_000 ||
        !/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(signingKey)) return false
    const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(signingKey, "base64").toString("base64url") }, format: "jwk" })
    return verify(null, Buffer.from(distributionStatement(origin, actor, authVersion, request)), publicKey, Buffer.from(request.signature, "base64"))
  } catch { return false }
}
