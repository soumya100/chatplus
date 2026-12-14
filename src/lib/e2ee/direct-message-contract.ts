import {z} from "zod"
import {messageRecipientsSchema,siblingRecipientsSchema,megolmCiphertextSchema} from "./message-contract"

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
  z.object({...proof,action:z.literal("history"),after:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)}).strict(),
])
export type DirectMessageRequest=z.infer<typeof directMessageRequestSchema>
export type DirectSend=Extract<DirectMessageRequest,{action:"send"}>
export type DirectMessageProof=Omit<DirectMessageRequest,"signature">&Partial<Pick<DirectSend,"eventId"|"createdAt"|"recipients"|"ownRecipients"|"content">>&{after?:number}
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
  return JSON.stringify(["chatplus-e2ee-direct-message-v1",origin,actor,version,request.action,request.deviceId,request.peerAccountId,request.roomId,request.activationId,request.timestamp,request.nonce,request.action==="send"?sendFields(request as DirectSend):[request.after]])
}
export function directMessageIdentity(origin:string,actor:string,request:DirectSend){
  return JSON.stringify(["chatplus-e2ee-direct-message-id-v1",origin,actor,request.deviceId,request.peerAccountId,request.roomId,request.activationId,sendFields(request)])
}
