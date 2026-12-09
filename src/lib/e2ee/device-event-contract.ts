import { z } from "zod"

const accountId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const deviceId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const publicKey = z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/)
const eventId = z.string().regex(/^[a-f0-9]{32}$/)
const ms = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
export const DEVICE_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const encryptedDeviceEnvelope = z.object({
  algorithm: z.literal("m.olm.v1.curve25519-aes-sha2"),
  senderKey: publicKey,
  recipientKey: publicKey,
  type: z.union([z.literal(0), z.literal(1)]),
  body: z.string().min(1).max(16384).regex(/^[A-Za-z0-9+/]+={0,2}$/),
}).strict()
const proof = {
  deviceId, peerAccountId: accountId, peerDeviceId: deviceId,
  timestamp: ms, nonce: z.string().regex(/^[a-f0-9]{64}$/),
  signature: z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]$/),
}
export const deviceEventRequestSchema = z.discriminatedUnion("action", [
  z.object({ ...proof, action: z.literal("send"), eventId, createdAt: ms, envelope: encryptedDeviceEnvelope }).strict(),
  z.object({ ...proof, action: z.literal("pull") }).strict(),
  z.object({ ...proof, action: z.literal("ack"), eventId }).strict(),
])
export type DeviceEventRequest = z.infer<typeof deviceEventRequestSchema>
export type DeviceEnvelope = z.infer<typeof encryptedDeviceEnvelope>
export type DeviceEventProof = Omit<DeviceEventRequest, "signature"> & { eventId?: string; createdAt?: number; envelope?: DeviceEnvelope }
export function deviceEventStatement(origin: string, actor: string, authVersion: number, request: DeviceEventProof) {
  const e = request.envelope
  return JSON.stringify(["chatplus-e2ee-device-event-v1", origin, actor, authVersion, request.action, request.deviceId,
    request.peerAccountId, request.peerDeviceId, request.timestamp, request.nonce, request.eventId || "",
    request.createdAt || 0, e ? [e.algorithm, e.senderKey, e.recipientKey, e.type, e.body] : null])
}
// Stable digest input across signed retry attempts. The request nonce,
// session version and fresh signature are deliberately excluded.
export function deviceEventIdentity(origin: string, actor: string, request: Extract<DeviceEventRequest, { action: "send" }>) {
  const e = request.envelope
  return JSON.stringify(["chatplus-e2ee-device-event-id-v1", origin, actor, request.deviceId, request.peerAccountId,
    request.peerDeviceId, request.eventId, request.createdAt, e.algorithm, e.senderKey, e.recipientKey, e.type, e.body])
}
