import { z } from "zod"

const id = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const key = z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/)
const sig = z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]$/)
const signatureMap = z.record(z.string(), z.record(z.string(), sig))
const deviceBundle = z.object({
  algorithms: z.array(z.enum(["m.olm.v1.curve25519-aes-sha2", "m.megolm.v1.aes-sha2"])).length(2),
  device_id: id, user_id: z.string().max(255),
  keys: z.record(z.string(), key), signatures: signatureMap,
}).strict()
const prekey = z.object({ key, signatures: signatureMap }).strict()
const queryResponse = z.object({ device_keys: z.record(z.string(), z.record(id, deviceBundle)), failures: z.object({}).strict() }).strict()
const claimResponse = z.object({ one_time_keys: z.record(z.string(), z.record(id, z.record(z.string().regex(/^signed_curve25519:[A-Za-z0-9+/=_-]{1,64}$/), prekey))), failures: z.object({}).strict() }).strict()

export type DistributionProof = {
  action: "query" | "claim"; senderDeviceId: string; targetAccountId: string;
  targetDeviceId?: string; generation: string; timestamp: number; nonce: string
}
export function distributionStatement(origin: string, actor: string, authVersion: number, request: DistributionProof) {
  return JSON.stringify(["chatplus-e2ee-key-distribution-v2", origin, actor, authVersion, request.action,
    request.senderDeviceId, request.targetAccountId, request.targetDeviceId || "", request.generation, request.timestamp, request.nonce])
}
export function validateDeviceQuery(raw: unknown, user: string) {
  const result = queryResponse.parse(raw)
  const devices = result.device_keys[user]
  if (Object.keys(result.device_keys).length !== 1 || !devices || Object.keys(devices).length > 10) throw new Error("Unexpected device directory.")
  for (const [deviceId, bundle] of Object.entries(devices)) {
    if (bundle.device_id !== deviceId || bundle.user_id !== user || new Set(bundle.algorithms).size !== 2 ||
        Object.keys(bundle.keys).length !== 2 || !bundle.keys["ed25519:" + deviceId] || !bundle.keys["curve25519:" + deviceId] ||
        Object.keys(bundle.signatures).length !== 1 || Object.keys(bundle.signatures[user] || {}).length !== 1 ||
        !bundle.signatures[user]?.["ed25519:" + deviceId]) throw new Error("Unexpected signed device identity.")
  }
  return result
}
export function validatePrekeyClaim(raw: unknown, user: string, deviceId: string) {
  const result = claimResponse.parse(raw)
  const devices = result.one_time_keys[user]
  const keys = devices?.[deviceId]
  if (Object.keys(result.one_time_keys).length !== 1 || !devices || Object.keys(devices).length !== 1 || !keys ||
      Object.keys(keys).length !== 1) throw new Error("No usable one-time key returned.")
  const value = Object.values(keys)[0]
  if (Object.keys(value.signatures).length !== 1 || Object.keys(value.signatures[user] || {}).length !== 1 ||
      !value.signatures[user]?.["ed25519:" + deviceId]) throw new Error("Unexpected prekey signer.")
  return keys
}

// A same-account query must include the current browser and every active
// sibling before it is imported into the native SDK. Partial responses must
// not cause native device deletion or silently exclude a recipient.
export function validateOwnDeviceDirectory(raw:unknown,user:string,expected:readonly {deviceId:string;ed25519:string;curve25519:string}[]){
  const result=validateDeviceQuery(raw,user)
  const rows=result.device_keys[user]
  if(!expected.length||expected.length>10||Object.keys(rows).length!==expected.length||new Set(expected.map(d=>d.deviceId)).size!==expected.length)throw new Error("Incomplete own-account device directory.")
  for(const d of expected){
    const bundle=rows[d.deviceId]
    if(!bundle||bundle.keys["ed25519:"+d.deviceId]!==d.ed25519||bundle.keys["curve25519:"+d.deviceId]!==d.curve25519)throw new Error("Own-account device keys changed.")
  }
  return result
}
