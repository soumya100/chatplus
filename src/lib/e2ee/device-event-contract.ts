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
const generationSchema = z.union([z.literal(""),z.string().regex(/^[a-f0-9]{64}$/)])
const proof = {
  deviceId, peerAccountId: accountId, peerDeviceId: deviceId, generation: generationSchema, conversationAccountId:accountId.optional(),directPreparationId:eventId.optional(),directActivationId:eventId.optional(),
  timestamp: ms, nonce: z.string().regex(/^[a-f0-9]{64}$/),
  signature: z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]$/),
}
export const deviceEventRequestSchema = z.discriminatedUnion("action", [
  z.object({ ...proof, action: z.literal("send"), eventId, createdAt: ms, envelope: encryptedDeviceEnvelope }).strict(),
  z.object({ ...proof, action: z.literal("pull") }).strict(),
  z.object({ ...proof, action: z.literal("ack"), eventId }).strict(),
  z.object({ ...proof, action: z.literal("discard"), eventId, fingerprint:z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
])
export type DeviceEventRequest = z.infer<typeof deviceEventRequestSchema>
export type DeviceEnvelope = z.infer<typeof encryptedDeviceEnvelope>
export type DeviceEventProof = Omit<DeviceEventRequest, "signature"> & { eventId?: string; createdAt?: number; envelope?: DeviceEnvelope; fingerprint?:string }
export function deviceEventStatement(origin: string, actor: string, authVersion: number, request: DeviceEventProof) {
  const e = request.envelope
  if(request.directActivationId)return JSON.stringify(["chatplus-e2ee-active-direct-event-v1",origin,actor,authVersion,request.action,request.deviceId,request.peerAccountId,request.peerDeviceId,request.conversationAccountId||"",request.generation,request.directActivationId,request.timestamp,request.nonce,request.eventId||"",request.createdAt||0,request.fingerprint||"",e?[e.algorithm,e.senderKey,e.recipientKey,e.type,e.body]:null])
  if(request.directPreparationId)return JSON.stringify(["chatplus-e2ee-direct-preparation-event-v1",origin,actor,authVersion,request.action,request.deviceId,request.peerAccountId,request.peerDeviceId,request.conversationAccountId||"",request.generation,request.directPreparationId,request.timestamp,request.nonce,request.eventId||"",request.createdAt||0,request.fingerprint||"",e?[e.algorithm,e.senderKey,e.recipientKey,e.type,e.body]:null])
  if(request.conversationAccountId)return JSON.stringify(["chatplus-e2ee-scoped-device-event-v1",origin,actor,authVersion,request.action,request.deviceId,request.peerAccountId,request.peerDeviceId,request.conversationAccountId,request.generation,request.timestamp,request.nonce,request.eventId||"",request.createdAt||0,request.fingerprint||"",e?[e.algorithm,e.senderKey,e.recipientKey,e.type,e.body]:null])
  // Preserve the existing send/pull/ack signatures, including queued v2
  // ciphertext. A discard signs the exact fingerprint in a separate domain.
  if(request.action==="discard")return JSON.stringify(["chatplus-e2ee-device-event-discard-v1",origin,actor,authVersion,request.deviceId,request.generation,request.peerAccountId,request.peerDeviceId,request.timestamp,request.nonce,request.eventId,request.fingerprint])
  return JSON.stringify(["chatplus-e2ee-device-event-v2", origin, actor, authVersion, request.action, request.deviceId, request.generation,
    request.peerAccountId, request.peerDeviceId, request.timestamp, request.nonce, request.eventId || "",
    request.createdAt || 0, e ? [e.algorithm, e.senderKey, e.recipientKey, e.type, e.body] : null])
}
// Stable digest input across signed retry attempts. The request nonce,
// session version and fresh signature are deliberately excluded.
export function deviceEventIdentity(origin: string, actor: string, request: Extract<DeviceEventRequest, { action: "send" }>) {
  const e = request.envelope
  if(request.directActivationId)return JSON.stringify(["chatplus-e2ee-active-direct-event-id-v1",origin,actor,request.deviceId,request.peerAccountId,request.peerDeviceId,request.conversationAccountId||"",request.generation,request.directActivationId,request.eventId,request.createdAt,e.algorithm,e.senderKey,e.recipientKey,e.type,e.body])
  if(request.directPreparationId)return JSON.stringify(["chatplus-e2ee-direct-preparation-event-id-v1",origin,actor,request.deviceId,request.peerAccountId,request.peerDeviceId,request.conversationAccountId||"",request.generation,request.directPreparationId,request.eventId,request.createdAt,e.algorithm,e.senderKey,e.recipientKey,e.type,e.body])
  if(request.conversationAccountId)return JSON.stringify(["chatplus-e2ee-scoped-device-event-id-v1",origin,actor,request.deviceId,request.peerAccountId,request.peerDeviceId,request.conversationAccountId,request.generation,request.eventId,request.createdAt,e.algorithm,e.senderKey,e.recipientKey,e.type,e.body])
  return JSON.stringify(["chatplus-e2ee-device-event-id-v2", origin, actor, request.deviceId, request.peerAccountId, request.generation,
    request.peerDeviceId, request.eventId, request.createdAt, e.algorithm, e.senderKey, e.recipientKey, e.type, e.body])
}


export const DEVICE_PROBE_TYPE = "io.chatplus.e2ee.probe.v1"
export const deviceProbeContent = z.object({ eventId, purpose: z.literal("transport-check") }).strict()
const queuedEvent = z.object({
  eventId, senderAccountId: accountId, senderDeviceId: deviceId, recipientAccountId: accountId, recipientDeviceId: deviceId,
  state: z.literal("pending"), generation: generationSchema, conversationAccountId:accountId.optional(),directPreparationId:eventId.optional(),directActivationId:eventId.optional(), queuedAt: ms, expiresAt: ms,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  envelope: encryptedDeviceEnvelope,
  proof: z.object({ authVersion: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), timestamp: ms,
    nonce: proof.nonce, signature: proof.signature, createdAt: ms }).strict(),
}).strict()
export type QueuedDeviceEvent = z.infer<typeof queuedEvent>
export function validateDeviceInbox(raw: unknown, actor: string, own: { deviceId: string; curve25519: string }, peerAccount: string, peer: { deviceId: string; curve25519: string }, generation: string, now = Date.now(),conversationAccountId?:string,directPreparationId?:string,directActivationId?:string) {
  if(directActivationId&&directPreparationId)throw new Error("Conflicting direct event scopes.")
  if((directPreparationId||directActivationId)&&(!generation||(actor===peerAccount&&!conversationAccountId)))throw new Error("Invalid direct preparation scope.")
  if(conversationAccountId&&(actor!==peerAccount||conversationAccountId===actor))throw new Error("Invalid sibling conversation scope.")
  if(actor===peerAccount&&(own.deviceId===peer.deviceId||(!conversationAccountId&&generation!=="")))throw new Error("Invalid same-account inbox scope.")
  const result = z.object({ events: z.array(queuedEvent).max(20), hasMore: z.boolean() }).strict().parse(raw)
  const ids = new Set<string>()
  for (const event of result.events) {
    if (event.directActivationId!==directActivationId || event.directPreparationId!==directPreparationId || event.conversationAccountId!==conversationAccountId || event.generation !== generation || ids.has(event.eventId) || event.senderAccountId !== peerAccount || event.senderDeviceId !== peer.deviceId ||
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
    peerDeviceId: event.recipientDeviceId, generation: event.generation, ...(event.conversationAccountId?{conversationAccountId:event.conversationAccountId}:{}),...(event.directPreparationId?{directPreparationId:event.directPreparationId}:{}),...(event.directActivationId?{directActivationId:event.directActivationId}:{}), eventId: event.eventId, createdAt: event.proof.createdAt,
    timestamp: event.proof.timestamp, nonce: event.proof.nonce, signature: event.proof.signature, envelope: event.envelope }
}
export function olmEventContent(envelope: DeviceEnvelope) {
  return { algorithm: envelope.algorithm, sender_key: envelope.senderKey,
    ciphertext: { [envelope.recipientKey]: { type: envelope.type, body: envelope.body } } }
}
export function extractOlmEnvelope(raw: unknown, senderKey: string, recipientKey: string): DeviceEnvelope {
  const content = z.object({
    algorithm: z.literal("m.olm.v1.curve25519-aes-sha2"), sender_key: publicKey,
    // The native SDK may include a local transport ID on challenges and receipts.
    // Validate it here and omit it from the signed ChatPlus wire envelope.
    "org.matrix.msgid": z.string().min(1).max(255).optional(),
    ciphertext: z.record(publicKey, z.object({ type: z.union([z.literal(0), z.literal(1)]), body: z.string() }).strict()),
  }).strict().parse(raw)
  const cipher = content.ciphertext[recipientKey]
  if (content.sender_key !== senderKey || Object.keys(content.ciphertext).length !== 1 || !cipher) throw new Error("Unexpected encrypted recipient.")
  return encryptedDeviceEnvelope.parse({ algorithm: content.algorithm, senderKey, recipientKey, ...cipher })
}


// Native SDK room-key packets may include the Matrix to-device message ID.
// Validate the complete fanout before any packet can reach the transport.
export const testRoomKeyContent = z.object({
  algorithm: z.literal("m.megolm.v1.aes-sha2"),
  room_id: z.string().regex(/^!chatplus-test-[a-f0-9]{64}:chatplus\.invalid$/),
  session_id: z.string().min(1).max(255),
}).passthrough()

export function validateTestRoomKey(raw: unknown, expectedRoom: string) {
  const content = testRoomKeyContent.parse(raw)
  if (content.room_id !== expectedRoom) throw new Error("Unexpected test room key.")
  return { sessionId: content.session_id }
}

export type RoomKeyRecipient = { deviceId: string; curve25519: string }
export type RoomKeyPacket = { requestId: string; recipients: { deviceId: string; envelope: DeviceEnvelope }[] }

export function validateRoomKeyPackets(requests: { id?: string; event_type: string; body: string }[], user: string, senderKey: string, expected: RoomKeyRecipient[]): RoomKeyPacket[] {
  if (!expected.length || expected.length > 10 || !requests.length || requests.length > 10 ||
      new Set(expected.map(device => device.deviceId)).size !== expected.length ||
      new Set(expected.map(device => device.curve25519)).size !== expected.length) throw new Error("Invalid room-key recipient set.")
  const seen = new Set<string>()
  const requestIds = new Set<string>()
  const packets: RoomKeyPacket[] = []
  for (const request of requests) {
    if (request.event_type !== "m.room.encrypted" || typeof request.id !== "string" || !request.id ||
        request.id.length > 256 || requestIds.has(request.id) || request.body.length > 200_000) throw new Error("Unexpected SDK room-key request.")
    requestIds.add(request.id)
    const body = z.object({ messages: z.record(z.string(), z.record(deviceId, z.unknown())) }).strict().parse(JSON.parse(request.body))
    const messages = body.messages[user]
    if (Object.keys(body.messages).length !== 1 || !messages || !Object.keys(messages).length) throw new Error("Unexpected room-key fanout user.")
    const recipients: RoomKeyPacket["recipients"] = []
    for (const [id, raw] of Object.entries(messages)) {
      const recipient = expected.find(item => item.deviceId === id)
      if (!recipient || seen.has(id)) throw new Error("Unexpected or duplicate room-key recipient.")
      const content = z.object({
        algorithm: z.literal("m.olm.v1.curve25519-aes-sha2"), sender_key: publicKey,
        ciphertext: z.record(publicKey, z.object({ type: z.union([z.literal(0), z.literal(1)]), body: z.string() }).strict()),
        "org.matrix.msgid": z.string().min(1).max(255).optional(),
      }).strict().parse(raw)
      recipients.push({deviceId: id, envelope: extractOlmEnvelope({algorithm:content.algorithm,sender_key:content.sender_key,ciphertext:content.ciphertext}, senderKey, recipient.curve25519)})
      seen.add(id)
    }
    packets.push({requestId: request.id, recipients})
  }
  if (seen.size !== expected.length) throw new Error("Incomplete room-key fanout.")
  return packets
}

export type AccountRoomKeyRecipient=RoomKeyRecipient&{user:string}
export type AccountRoomKeyPacket={requestId:string;recipients:{user:string;deviceId:string;envelope:DeviceEnvelope}[]}
// Validate all users and devices in a native request together, before sending
// any packet or acknowledging the SDK request. IDs are account-qualified.
export function validateMultiAccountRoomKeyPackets(requests:{id?:string;event_type:string;body:string}[],senderKey:string,expected:AccountRoomKeyRecipient[]):AccountRoomKeyPacket[]{
  if(!expected.length||expected.length>19||!requests.length||requests.length>20)throw new Error("Invalid multi-device fanout size.")
  const key=(user:string,id:string)=>JSON.stringify([user,id])
  const directory=new Map(expected.map(d=>[key(d.user,d.deviceId),d]))
  if(directory.size!==expected.length||new Set(expected.map(d=>d.curve25519)).size!==expected.length||expected.some(d=>d.curve25519===senderKey))throw new Error("Conflicting fanout identities.")
  const seen=new Set<string>(),ids=new Set<string>()
  const result:AccountRoomKeyPacket[]=[]
  for(const request of requests){
    if(!request.id||request.id.length>256||ids.has(request.id)||request.event_type!=="m.room.encrypted"||request.body.length>400000)throw new Error("Invalid native fanout request.")
    ids.add(request.id)
    const body=z.object({messages:z.record(z.string(),z.record(deviceId,z.unknown()))}).strict().parse(JSON.parse(request.body))
    const recipients:AccountRoomKeyPacket["recipients"]=[]
    for(const [user,devices] of Object.entries(body.messages)){
      if(!Object.keys(devices).length)throw new Error("Empty native fanout recipient.")
      for(const [id,raw] of Object.entries(devices)){
        const k=key(user,id),d=directory.get(k)
        if(!d||seen.has(k))throw new Error("Unexpected or duplicate multi-account recipient.")
        const content=z.object({algorithm:z.literal("m.olm.v1.curve25519-aes-sha2"),sender_key:publicKey,ciphertext:z.record(publicKey,z.object({type:z.union([z.literal(0),z.literal(1)]),body:z.string()}).strict()),"org.matrix.msgid":z.string().min(1).max(255).optional()}).strict().parse(raw)
        recipients.push({user,deviceId:id,envelope:extractOlmEnvelope({algorithm:content.algorithm,sender_key:content.sender_key,ciphertext:content.ciphertext},senderKey,d.curve25519)})
        seen.add(k)
      }
    }
    if(!recipients.length)throw new Error("Empty native fanout request.")
    result.push({requestId:request.id,recipients})
  }
  if(seen.size!==directory.size)throw new Error("Incomplete multi-account fanout.")
  return result
}

// Native direct preparation never accepts a test-room key as a valid receipt.
export function validateDirectPreparationRoomKey(raw:unknown,expectedRoom:string){
  const value=testRoomKeyContent.extend({room_id:z.string().regex(/^!chatplus-direct-[a-f0-9]{64}:chatplus\.invalid$/)}).parse(raw)
  if(value.room_id!==expectedRoom)throw new Error("Unexpected direct preparation room key.")
  return {sessionId:value.session_id}
}
