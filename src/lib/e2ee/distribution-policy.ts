import { createPublicKey, verify } from "node:crypto"
import { z } from "zod"
import { deviceIdSchema } from "./device-policy"
import { distributionStatement } from "./distribution-contract"
export { distributionStatement } from "./distribution-contract"

const accountId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const proof = {
  senderDeviceId: deviceIdSchema,
  targetAccountId: accountId,
  generation: z.union([z.literal(""),z.string().regex(/^[a-f0-9]{64}$/)]),
  timestamp: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  nonce: z.string().regex(/^[a-f0-9]{64}$/),
  signature: z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]$/),
}
export const distributionRequestSchema = z.discriminatedUnion("action", [
  z.object({ ...proof, action: z.literal("query") }).strict(),
  z.object({ ...proof, action: z.literal("claim"), targetDeviceId: deviceIdSchema }).strict(),
])
export type DistributionRequest = z.infer<typeof distributionRequestSchema>

export function verifyDistributionRequest(origin: string, actor: string, authVersion: number, request: DistributionRequest, signingKey: string, now = Date.now()) {
  try {
    if (!Number.isSafeInteger(authVersion) || authVersion < 0 || Math.abs(now - request.timestamp) > 60_000 ||
        !/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(signingKey)) return false
    if(actor===request.targetAccountId&&(request.generation!==""||(request.action==="claim"&&request.targetDeviceId===request.senderDeviceId)))return false
    const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(signingKey, "base64").toString("base64url") }, format: "jwk" })
    return verify(null, Buffer.from(distributionStatement(origin, actor, authVersion, request)), publicKey, Buffer.from(request.signature, "base64"))
  } catch { return false }
}
