import { z } from "zod"

const account = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const device = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const publicKey = z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/)
const eventId = z.string().regex(/^[a-f0-9]{32}$/)
const timestamp = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
export const EXPERIMENTAL_MESSAGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const experimentalRoomSchema = z.string().regex(/^!chatplus-test-[a-f0-9]{64}:chatplus\.invalid$/)
export const messageRecipientSchema = z.object({deviceId:device,ed25519:publicKey,curve25519:publicKey}).strict()
const uniqueRecipients=(items:z.infer<typeof messageRecipientSchema>[]) =>
  new Set(items.map(item=>item.deviceId)).size===items.length &&
  new Set(items.map(item=>item.curve25519)).size===items.length &&
  new Set(items.map(item=>item.ed25519)).size===items.length
export const siblingRecipientsSchema=z.array(messageRecipientSchema).max(9).refine(uniqueRecipients,"Duplicate sibling identity")
export const messageRecipientsSchema = z.array(messageRecipientSchema).min(1).max(10).refine(items =>
  new Set(items.map(item=>item.deviceId)).size === items.length &&
  new Set(items.map(item=>item.curve25519)).size === items.length &&
  new Set(items.map(item=>item.ed25519)).size === items.length, "Duplicate recipient identity")
export const megolmCiphertextSchema = z.object({
  algorithm:z.literal("m.megolm.v1.aes-sha2"),
  ciphertext:z.string().min(1).max(8192).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  device_id:device,
  sender_key:publicKey,
  session_id:publicKey,
}).strict()
const proof = {
  deviceId:device, peerAccountId:account, roomId:experimentalRoomSchema,
  timestamp, nonce:z.string().regex(/^[a-f0-9]{64}$/),
  signature:z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]$/),
}
export const experimentalMessageRequestSchema = z.discriminatedUnion("action",[
  z.object({...proof,action:z.literal("send"),eventId,createdAt:timestamp,recipients:messageRecipientsSchema,ownRecipients:siblingRecipientsSchema.optional(),content:megolmCiphertextSchema}).strict(),
  z.object({...proof,action:z.literal("history"),after:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)}).strict(),
])
export type ExperimentalMessageRequest = z.infer<typeof experimentalMessageRequestSchema>
export type ExperimentalSend = Extract<ExperimentalMessageRequest,{action:"send"}>
export type ExperimentalMessageProof = Omit<ExperimentalMessageRequest,"signature"> & Partial<Pick<ExperimentalSend,"eventId"|"createdAt"|"recipients"|"ownRecipients"|"content">> & {after?:number}
export const experimentalGenerationSchema=z.union([z.literal(""),z.string().regex(/^[a-f0-9]{64}$/)])
export const experimentalRoomContextSchema=z.object({peerAccountId:account,generation:experimentalGenerationSchema,roomId:experimentalRoomSchema}).strict()
export function experimentalRoomInput(origin:string,actor:string,peer:string,generation="") {
  experimentalGenerationSchema.parse(generation)
  return generation
    ? JSON.stringify(["chatplus-e2ee-test-room-v2",origin,...[actor,peer].sort(),generation])
    : JSON.stringify(["chatplus-e2ee-test-room-v1",origin,...[actor,peer].sort()])
}
function sendFields(request:Pick<ExperimentalSend,"eventId"|"createdAt"|"recipients"|"ownRecipients"|"content">) {
  const c=request.content
  const roster=(rows:z.infer<typeof messageRecipientSchema>[])=>[...rows].sort((a,b)=>a.deviceId<b.deviceId?-1:a.deviceId>b.deviceId?1:0).map(r=>[r.deviceId,r.ed25519,r.curve25519])
  // Legacy peer-only signatures remain verifiable. Presence of the sibling
  // audience (including an empty list) is explicitly signed.
  return [request.eventId,request.createdAt,roster(request.recipients),[c.algorithm,c.ciphertext,c.device_id,c.sender_key,c.session_id],...(request.ownRecipients===undefined?[]:[roster(request.ownRecipients)])]
}
export function experimentalMessageStatement(origin:string,actor:string,version:number,request:ExperimentalMessageProof) {
  const fields=request.action==="send" ? sendFields(request as ExperimentalSend) : [request.after]
  return JSON.stringify([request.action==="send"&&request.ownRecipients!==undefined?"chatplus-e2ee-experimental-message-v2":"chatplus-e2ee-experimental-message-v1",origin,actor,version,request.action,request.deviceId,request.peerAccountId,request.roomId,request.timestamp,request.nonce,fields])
}
export function experimentalMessageIdentity(origin:string,actor:string,request:ExperimentalSend) {
  return JSON.stringify([request.ownRecipients!==undefined?"chatplus-e2ee-experimental-message-id-v2":"chatplus-e2ee-experimental-message-id-v1",origin,actor,request.deviceId,request.peerAccountId,request.roomId,sendFields(request)])
}


export const testMessageContent = z.object({
  msgtype:z.literal("m.text"),
  body:z.string().min(1).max(500),
  chatplus_event_id:eventId,
}).strict()
export const experimentalHistoryEvent = z.object({
  eventId,roomId:experimentalRoomSchema,senderAccountId:account,peerAccountId:account,senderDeviceId:device,
  content:megolmCiphertextSchema,recipients:messageRecipientsSchema,ownRecipients:siblingRecipientsSchema.optional(),createdAt:timestamp,queuedAt:timestamp,
  expiresAt:timestamp,sequence:timestamp,fingerprint:z.string().regex(/^[a-f0-9]{64}$/),
  proof:z.object({authVersion:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),timestamp,nonce:proof.nonce,signature:proof.signature}).strict(),
}).strict()
export type ExperimentalHistoryEvent=z.infer<typeof experimentalHistoryEvent>
export function reconstructExperimentalSend(event:ExperimentalHistoryEvent):ExperimentalSend {
  return {action:"send",deviceId:event.senderDeviceId,peerAccountId:event.peerAccountId,roomId:event.roomId,
    eventId:event.eventId,createdAt:event.createdAt,recipients:event.recipients,...(event.ownRecipients===undefined?{}:{ownRecipients:event.ownRecipients}),content:event.content,
    timestamp:event.proof.timestamp,nonce:event.proof.nonce,signature:event.proof.signature}
}
export function validateExperimentalHistory(raw:unknown,roomId:string,actor:string,peer:string,own:z.infer<typeof messageRecipientSchema>,after:number,now=Date.now()) {
  const page=z.object({events:z.array(experimentalHistoryEvent).max(20),nextAfter:z.number().int().nonnegative(),hasMore:z.boolean()}).strict().parse(raw)
  let cursor=after
  const ids=new Set<string>()
  for(const event of page.events){
    const matches=(r:z.infer<typeof messageRecipientSchema>)=>r.deviceId===own.deviceId&&r.ed25519===own.ed25519&&r.curve25519===own.curve25519
    const outgoing=event.senderAccountId===actor && event.peerAccountId===peer &&
      ((event.senderDeviceId===own.deviceId&&event.content.sender_key===own.curve25519)||(event.senderDeviceId!==own.deviceId&&event.ownRecipients?.some(matches)))
    const incoming=event.senderAccountId===peer && event.peerAccountId===actor && event.recipients.some(matches)
    const id=JSON.stringify([event.senderAccountId,event.senderDeviceId,event.eventId])
    if(event.roomId!==roomId || (!outgoing&&!incoming) || ids.has(id) || event.sequence<=cursor || event.content.device_id!==event.senderDeviceId ||
      event.expiresAt!==event.createdAt+EXPERIMENTAL_MESSAGE_RETENTION_MS || event.expiresAt<=now || event.createdAt>event.queuedAt ||
      event.queuedAt>now+60_000 || Math.abs(event.queuedAt-event.proof.timestamp)>60_000) throw new Error("Unexpected encrypted history event.")
    cursor=event.sequence
    ids.add(id)
  }
  if(page.nextAfter!==cursor || (page.hasMore && !page.events.length)) throw new Error("Invalid encrypted history cursor.")
  return page
}
