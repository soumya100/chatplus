import {z} from "zod"
import {messageRecipientsSchema,siblingRecipientsSchema,megolmCiphertextSchema,experimentalHistoryEvent,messageRecipientSchema,EXPERIMENTAL_MESSAGE_RETENTION_MS} from "./message-contract"

// Fixed pilot policy; not a production SLA. Pending-send retry freshness
// remains seven days, independent of ciphertext history retention.
export const DIRECT_MESSAGE_RETENTION_MS=30*24*60*60*1000
export const DIRECT_MESSAGE_CAPACITY=2048
const account=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).refine(id=>!id.includes("--"))
const device=z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const id=z.string().regex(/^[a-f0-9]{32}$/)
const timestamp=z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
export const directGenerationSchema=z.string().regex(/^[a-f0-9]{64}$/)
export const directRoomSchema=z.string().regex(/^!chatplus-direct-[a-f0-9]{64}:chatplus\.invalid$/)
export const directPolicySchema=z.object({
  version:z.literal(1),mode:z.literal("encrypted-direct"),participants:z.tuple([account,account]),
  generation:directGenerationSchema,activationId:id,roomId:directRoomSchema,activatedAt:timestamp,
}).strict().refine(p=>p.participants[0]<p.participants[1],"Noncanonical participants")
export type DirectPolicy=z.infer<typeof directPolicySchema>
const proof={deviceId:device,peerAccountId:account,roomId:directRoomSchema,activationId:id,timestamp,nonce:z.string().regex(/^[a-f0-9]{64}$/),signature:z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]$/)}
export const directMessageRequestSchema=z.discriminatedUnion("action",[
  z.object({...proof,action:z.literal("send"),eventId:id,createdAt:timestamp,recipients:messageRecipientsSchema,ownRecipients:siblingRecipientsSchema,content:megolmCiphertextSchema}).strict(),
  z.object({...proof,action:z.literal("history"),after:z.number().int().nonnegative().max(1000000000000)}).strict(),
  z.object({...proof,action:z.literal("receipt"),eventId:id,fingerprint:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
])
export type DirectMessageRequest=z.infer<typeof directMessageRequestSchema>
export type DirectSend=Extract<DirectMessageRequest,{action:"send"}>
export type DirectMessageProof=Omit<DirectMessageRequest,"signature">&Partial<Pick<DirectSend,"eventId"|"createdAt"|"recipients"|"ownRecipients"|"content">>&{after?:number;fingerprint?:string}
export function directRoomInput(origin:string,actor:string,peer:string,generation:string,activationId:string){
  directGenerationSchema.parse(generation)
  id.parse(activationId)
  return JSON.stringify(["chatplus-e2ee-direct-room-v1",origin,...[actor,peer].sort(),generation,activationId])
}
function sendFields(request:DirectSend){
  const roster=(rows:DirectSend["recipients"])=>[...rows].sort((a,b)=>a.deviceId<b.deviceId?-1:a.deviceId>b.deviceId?1:0).map(r=>[r.deviceId,r.ed25519,r.curve25519])
  const c=request.content
  return [request.eventId,request.createdAt,roster(request.recipients),roster(request.ownRecipients),[c.algorithm,c.ciphertext,c.device_id,c.sender_key,c.session_id]]
}
export function directMessageStatement(origin:string,actor:string,version:number,request:DirectMessageProof){
  return JSON.stringify(["chatplus-e2ee-direct-message-v1",origin,actor,version,request.action,request.deviceId,request.peerAccountId,request.roomId,request.activationId,request.timestamp,request.nonce,request.action==="send"?sendFields(request as DirectSend):request.action==="receipt"?[request.eventId,request.fingerprint]:[request.after]])
}
export function directMessageIdentity(origin:string,actor:string,request:DirectSend){
  return JSON.stringify(["chatplus-e2ee-direct-message-id-v1",origin,actor,request.deviceId,request.peerAccountId,request.roomId,request.activationId,sendFields(request)])
}

export const directRoomContextSchema=z.object({peerAccountId:account,generation:directGenerationSchema,roomId:directRoomSchema,activationId:id,activatedAt:timestamp}).strict()
export type DirectRoomContext=z.infer<typeof directRoomContextSchema>
export const directHistoryEvent=experimentalHistoryEvent.extend({roomId:directRoomSchema,activationId:id,ownRecipients:siblingRecipientsSchema}).strict()
export type DirectHistoryEvent=z.infer<typeof directHistoryEvent>
export function reconstructDirectSend(event:DirectHistoryEvent):DirectSend{
  return {action:"send",deviceId:event.senderDeviceId,peerAccountId:event.peerAccountId,roomId:event.roomId,activationId:event.activationId,eventId:event.eventId,createdAt:event.createdAt,recipients:event.recipients,ownRecipients:event.ownRecipients,content:event.content,timestamp:event.proof.timestamp,nonce:event.proof.nonce,signature:event.proof.signature}
}
export function validateDirectHistory(raw:unknown,context:DirectRoomContext,actor:string,peer:string,own:z.infer<typeof messageRecipientSchema>,after:number,now=Date.now()){
  if(context.peerAccountId!==peer||actor===peer||context.activatedAt>now)throw Error("Invalid direct room context.")
  const page=z.object({events:z.array(directHistoryEvent).max(20),nextAfter:z.number().int().nonnegative().max(1000000000000),hasMore:z.boolean()}).strict().parse(raw)
  let cursor=after
  const ids=new Set<string>()
  for(const event of page.events){
    const matches=(d:z.infer<typeof messageRecipientSchema>)=>d.deviceId===own.deviceId&&d.ed25519===own.ed25519&&d.curve25519===own.curve25519
    const outgoing=event.senderAccountId===actor&&event.peerAccountId===peer&&((event.senderDeviceId===own.deviceId&&event.content.sender_key===own.curve25519)||(event.senderDeviceId!==own.deviceId&&event.ownRecipients.some(matches)))
    const incoming=event.senderAccountId===peer&&event.peerAccountId===actor&&event.recipients.some(matches)
    const identity=JSON.stringify([event.senderAccountId,event.senderDeviceId,event.eventId])
    if(event.roomId!==context.roomId||event.activationId!==context.activationId||(!outgoing&&!incoming)||ids.has(identity)||event.sequence<=cursor||
       event.content.device_id!==event.senderDeviceId||event.createdAt<context.activatedAt||![EXPERIMENTAL_MESSAGE_RETENTION_MS,DIRECT_MESSAGE_RETENTION_MS].includes(event.expiresAt-event.createdAt)||
       event.expiresAt<=now||event.createdAt>event.queuedAt||event.queuedAt>now+60000||Math.abs(event.queuedAt-event.proof.timestamp)>60000)throw Error("Unexpected direct ciphertext event.")
    ids.add(identity);cursor=event.sequence
  }
  // The scan cursor can advance over ciphertext not addressed to this
  // device. Never require a visible message to advance a bounded page.
  if(page.nextAfter<cursor||(page.hasMore&&page.nextAfter<=after))throw Error("Invalid direct history cursor.")
  return page
}

export const directReceiptSchema=z.discriminatedUnion("state",[
  z.object({state:z.literal("unknown"),eventId:id}).strict(),
  z.object({state:z.literal("accepted"),eventId:id,sequence:z.number().int().positive().max(1000000000000),fingerprint:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
])
