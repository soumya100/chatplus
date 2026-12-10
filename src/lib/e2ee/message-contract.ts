import { z } from "zod"

const account = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const device = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const publicKey = z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/)
const eventId = z.string().regex(/^[a-f0-9]{32}$/)
const timestamp = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
export const EXPERIMENTAL_MESSAGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const experimentalRoomSchema = z.string().regex(/^!chatplus-test-[a-f0-9]{64}:chatplus\.invalid$/)
export const messageRecipientSchema = z.object({deviceId:device,ed25519:publicKey,curve25519:publicKey}).strict()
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
  z.object({...proof,action:z.literal("send"),eventId,createdAt:timestamp,recipients:messageRecipientsSchema,content:megolmCiphertextSchema}).strict(),
  z.object({...proof,action:z.literal("history"),after:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)}).strict(),
])
export type ExperimentalMessageRequest = z.infer<typeof experimentalMessageRequestSchema>
export type ExperimentalSend = Extract<ExperimentalMessageRequest,{action:"send"}>
export type ExperimentalMessageProof = Omit<ExperimentalMessageRequest,"signature"> & Partial<Pick<ExperimentalSend,"eventId"|"createdAt"|"recipients"|"content">> & {after?:number}
export function experimentalRoomInput(origin:string,actor:string,peer:string) {
  return JSON.stringify(["chatplus-e2ee-test-room-v1",origin,...[actor,peer].sort()])
}
function sendFields(request:Pick<ExperimentalSend,"eventId"|"createdAt"|"recipients"|"content">) {
  const c=request.content
  const recipients=[...request.recipients].sort((a,b)=>a.deviceId<b.deviceId?-1:a.deviceId>b.deviceId?1:0)
  return [request.eventId,request.createdAt,recipients.map(r=>[r.deviceId,r.ed25519,r.curve25519]),[c.algorithm,c.ciphertext,c.device_id,c.sender_key,c.session_id]]
}
export function experimentalMessageStatement(origin:string,actor:string,version:number,request:ExperimentalMessageProof) {
  const fields=request.action==="send" ? sendFields(request as ExperimentalSend) : [request.after]
  return JSON.stringify(["chatplus-e2ee-experimental-message-v1",origin,actor,version,request.action,request.deviceId,request.peerAccountId,request.roomId,request.timestamp,request.nonce,fields])
}
export function experimentalMessageIdentity(origin:string,actor:string,request:ExperimentalSend) {
  return JSON.stringify(["chatplus-e2ee-experimental-message-id-v1",origin,actor,request.deviceId,request.peerAccountId,request.roomId,sendFields(request)])
}
