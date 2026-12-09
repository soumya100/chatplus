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


export const DEVICE_PROBE_TYPE = "io.chatplus.e2ee.probe.v1"
export const deviceProbeContent = z.object({ eventId, purpose: z.literal("transport-check") }).strict()
const queuedEvent = z.object({
  eventId, senderAccountId: accountId, senderDeviceId: deviceId, recipientAccountId: accountId, recipientDeviceId: deviceId,
  state: z.literal("pending"), queuedAt: ms, expiresAt: ms,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  envelope: encryptedDeviceEnvelope,
  proof: z.object({ authVersion: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), timestamp: ms,
    nonce: proof.nonce, signature: proof.signature, createdAt: ms }).strict(),
}).strict()
export type QueuedDeviceEvent = z.infer<typeof queuedEvent>
export function validateDeviceInbox(raw: unknown, actor: string, own: { deviceId: string; curve25519: string }, peerAccount: string, peer: { deviceId: string; curve25519: string }, now = Date.now()) {
  const result = z.object({ events: z.array(queuedEvent).max(20), hasMore: z.boolean() }).strict().parse(raw)
  const ids = new Set<string>()
  for (const event of result.events) {
    if (ids.has(event.eventId) || event.senderAccountId !== peerAccount || event.senderDeviceId !== peer.deviceId ||
        event.recipientAccountId !== actor || event.recipientDeviceId !== own.deviceId ||
        event.envelope.senderKey !== peer.curve25519 || event.envelope.recipientKey !== own.curve25519 ||
        event.expiresAt !== event.proof.createdAt + DEVICE_EVENT_RETENTION_MS || event.expiresAt <= now ||
        event.proof.createdAt > event.queuedAt || event.queuedAt > now + 60_000 ||
        Math.abs(event.proof.timestamp - event.queuedAt) > 60_000) throw new Error("Unexpected encrypted inbox event.")
    ids.add(event.eventId)
  }
  return result
}

export function reconstructSendProof(event: QueuedDeviceEvent): Extract<DeviceEventRequest, { action: "send" }> {
  return { action: "send", deviceId: event.senderDeviceId, peerAccountId: event.recipientAccountId,
    peerDeviceId: event.recipientDeviceId, eventId: event.eventId, createdAt: event.proof.createdAt,
    timestamp: event.proof.timestamp, nonce: event.proof.nonce, signature: event.proof.signature, envelope: event.envelope }
}
export function olmEventContent(envelope: DeviceEnvelope) {
  return { algorithm: envelope.algorithm, sender_key: envelope.senderKey,
    ciphertext: { [envelope.recipientKey]: { type: envelope.type, body: envelope.body } } }
}
export function extractOlmEnvelope(raw: unknown, senderKey: string, recipientKey: string): DeviceEnvelope {
  const content = z.object({
    algorithm: z.literal("m.olm.v1.curve25519-aes-sha2"), sender_key: publicKey,
    ciphertext: z.record(publicKey, z.object({ type: z.union([z.literal(0), z.literal(1)]), body: z.string() }).strict()),
  }).strict().parse(raw)
  const cipher = content.ciphertext[recipientKey]
  if (content.sender_key !== senderKey || Object.keys(content.ciphertext).length !== 1 || !cipher) throw new Error("Unexpected encrypted recipient.")
  return encryptedDeviceEnvelope.parse({ algorithm: content.algorithm, senderKey, recipientKey, ...cipher })
}
