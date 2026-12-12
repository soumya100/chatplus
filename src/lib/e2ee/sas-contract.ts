import {z} from "zod"

export const SAS_TTL_MS=600_000
const account=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const device=z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const flow=z.string().regex(/^[a-f0-9]{16,128}$/)
const eventId=z.string().regex(/^[a-f0-9]{32}$/)
const ms=z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const b64=z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/)
const methods=z.tuple([z.literal("m.sas.v1")])
const macAlgorithm=z.enum(["hkdf-hmac-sha256.v2","org.matrix.msc3783.hkdf-hmac-sha256","hkdf-hmac-sha256","hmac-sha256"])
const keyAgreement=z.enum(["curve25519-hkdf-sha256","curve25519"])
const sasFormat=z.enum(["decimal","emoji"])
const formats=z.array(sasFormat).min(1).max(2)
const base={transaction_id:flow,"org.matrix.msgid":z.string().min(1).max(255).optional()}
const from={...base,from_device:device}
const prefix="m.key.verification."
export const sasEventSchema=z.discriminatedUnion("type",[
  z.object({type:z.literal("m.key.verification.request"),content:z.object({...from,methods,timestamp:ms}).strict()}).strict(),
  z.object({type:z.literal("m.key.verification.ready"),content:z.object({...from,methods}).strict()}).strict(),
  z.object({type:z.literal("m.key.verification.start"),content:z.object({...from,method:z.literal("m.sas.v1"),hashes:z.array(z.literal("sha256")).min(1).max(2),key_agreement_protocols:z.array(keyAgreement).min(1).max(2),message_authentication_codes:z.array(macAlgorithm).min(1).max(4),short_authentication_string:formats}).strict()}).strict(),
  z.object({type:z.literal("m.key.verification.accept"),content:z.object({...base,hash:z.literal("sha256"),key_agreement_protocol:keyAgreement,message_authentication_code:macAlgorithm,short_authentication_string:formats,commitment:b64}).strict()}).strict(),
  z.object({type:z.literal("m.key.verification.key"),content:z.object({...base,key:b64}).strict()}).strict(),
  z.object({type:z.literal("m.key.verification.mac"),content:z.object({...base,keys:b64,mac:z.record(z.string().regex(/^ed25519:[A-Za-z0-9+/_=-]{1,128}$/),b64).refine(m=>Object.keys(m).length>=1&&Object.keys(m).length<=4)}).strict()}).strict(),
  z.object({type:z.literal("m.key.verification.done"),content:z.object(base).strict()}).strict(),
  z.object({type:z.literal("m.key.verification.cancel"),content:z.object({...base,code:z.string().regex(/^m\.[a-z_]{1,40}$/),reason:z.string().min(1).max(160)}).strict()}).strict(),
])
export type SasEvent=z.infer<typeof sasEventSchema>
const generationSchema=z.union([z.literal(""),z.string().regex(/^[a-f0-9]{64}$/)])
const proof={deviceId:device,peerAccountId:account,peerDeviceId:device,generation:generationSchema,timestamp:ms,nonce:z.string().regex(/^[a-f0-9]{64}$/),signature:z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]$/)}
export const sasRequestSchema=z.discriminatedUnion("action",[
  z.object({...proof,action:z.literal("send"),flowId:flow,eventId,event:sasEventSchema}).strict(),
  z.object({...proof,action:z.literal("pull"),flowId:flow.optional()}).strict(),
  z.object({...proof,action:z.literal("ack"),flowId:flow,eventId}).strict(),
])
export type SasRequest=z.infer<typeof sasRequestSchema>
export type SasSend=Extract<SasRequest,{action:"send"}>
export type SasProof=Omit<SasRequest,"signature">&{flowId?:string;eventId?:string;event?:SasEvent}
export function canonicalSas(value:unknown):string{
  if(Array.isArray(value))return "["+value.map(canonicalSas).join(",")+"]"
  if(value!==null&&typeof value==="object"){
    const record=value as Record<string,unknown>
    return "{"+Object.keys(record).filter(k=>record[k]!==undefined).sort().map(k=>JSON.stringify(k)+":"+canonicalSas(record[k])).join(",")+"}"
  }
  return JSON.stringify(value)
}
export function sasStatement(origin:string,actor:string,version:number,request:SasProof){
  return canonicalSas(["chatplus-e2ee-sas-transport-v2",origin,actor,version,request.deviceId,request.peerAccountId,request.peerDeviceId,request.generation,request.action,request.timestamp,request.nonce,request.flowId||"",request.eventId||"",request.event||null])
}
export function sasEventIdentity(origin:string,actor:string,request:SasSend){
  return canonicalSas(["chatplus-e2ee-sas-event-v2",origin,actor,request.deviceId,request.peerAccountId,request.peerDeviceId,request.generation,request.flowId,request.eventId,request.event])
}
export function validateSasEvent(event:SasEvent,flowId:string,senderId:string){
  return event.content.transaction_id===flowId&&(!("from_device" in event.content)||event.content.from_device===senderId)
}
// Accept exactly one native SDK to-device recipient. No room messages or
// cross-signing requests are accepted by this narrow transport.
export function extractSasEvent(request:{event_type:string;body:string},user:string,recipient:string,flowId:string,sender:string):SasEvent{
  if(!request.event_type.startsWith(prefix)||request.body.length>8192)throw Error("Unexpected SDK verification request.")
  const body=z.object({messages:z.record(z.string(),z.record(device,z.unknown()))}).strict().parse(JSON.parse(request.body))
  const targets=body.messages[user]
  if(Object.keys(body.messages).length!==1||!targets||Object.keys(targets).length!==1||!Object.hasOwn(targets,recipient))throw Error("Unexpected SAS recipient.")
  const event=sasEventSchema.parse({type:request.event_type,content:targets[recipient]})
  if(!validateSasEvent(event,flowId,sender))throw Error("Unexpected SAS transaction or sender.")
  return event
}


const queuedSas=z.object({flowId:flow,eventId,event:sasEventSchema,senderAccountId:account,senderDeviceId:device,recipientAccountId:account,recipientDeviceId:device,generation:generationSchema,queuedAt:ms,fingerprint:z.string().regex(/^[a-f0-9]{64}$/),proof:z.object({authVersion:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),timestamp:ms,nonce:proof.nonce,signature:proof.signature}).strict()}).strict()
export type QueuedSas=z.infer<typeof queuedSas>
const pullSchema=z.discriminatedUnion("active",[
  z.object({active:z.literal(false),events:z.tuple([])}).strict(),
  z.object({active:z.literal(true),flowId:flow,expiresAt:ms,events:z.array(queuedSas).max(32)}).strict(),
])
export function validateSasPull(raw:unknown,actor:string,ownId:string,peer:string,peerId:string,generation:string,now=Date.now()){
  const result=pullSchema.parse(raw)
  if(!result.active)return result
  if(result.expiresAt<=now||result.expiresAt>now+SAS_TTL_MS+60_000)throw Error("Invalid SAS expiry.")
  const ids=new Set<string>()
  for(const item of result.events){
    if(item.generation!==generation||ids.has(item.eventId)||item.flowId!==result.flowId||item.senderAccountId!==peer||item.senderDeviceId!==peerId||item.recipientAccountId!==actor||item.recipientDeviceId!==ownId||
      !validateSasEvent(item.event,item.flowId,peerId)||item.queuedAt>now+60_000||Math.abs(item.queuedAt-item.proof.timestamp)>60_000||
      item.queuedAt>=result.expiresAt)throw Error("Unexpected SAS inbox record.")
    ids.add(item.eventId)
  }
  return result
}
export function reconstructSasSend(item:QueuedSas):SasSend{
  return {action:"send",deviceId:item.senderDeviceId,peerAccountId:item.recipientAccountId,peerDeviceId:item.recipientDeviceId,generation:item.generation,flowId:item.flowId,eventId:item.eventId,event:item.event,timestamp:item.proof.timestamp,nonce:item.proof.nonce,signature:item.proof.signature}
}
export const sasQueueReceipt=z.object({state:z.enum(["pending","acknowledged"]),flowId:flow,eventId}).strict()


// Local UI-to-controller binding, not a cryptographic proof or a transport
// field. Never persist, log or send these human comparison values.
const comparisonSchema=z.object({
  phase:z.literal("compare"),flowId:flow,expiresAt:ms,
  emoji:z.array(z.object({symbol:z.string().min(1).max(16),description:z.string().min(1).max(64)}).strict()).max(7),
  decimals:z.array(z.number().int().min(1000).max(9191)).max(3),
}).strict().refine(v=>(v.emoji.length===0||v.emoji.length===7)&&(v.decimals.length===0||v.decimals.length===3)&&(v.emoji.length===7||v.decimals.length===3))
export function sasComparisonBinding(value:unknown,now=Date.now()):string|null{
  const parsed=comparisonSchema.safeParse(value)
  if(!parsed.success||parsed.data.expiresAt<=now)return null
  const {flowId,expiresAt,emoji,decimals}=parsed.data
  return canonicalSas(["chatplus-local-sas-comparison-v1",flowId,expiresAt,emoji,decimals])
}
export function matchesSasComparison(value:unknown,binding:string|undefined,now=Date.now()):boolean{
  const current=sasComparisonBinding(value,now)
  return current!==null&&typeof binding==="string"&&binding===current
}


// A browser ceremony is tied to one observed fully authenticated sign-in,
// not merely an account or a revocation version.
export function sasSessionIdentity(id:unknown,version:unknown,authenticatedAt:unknown,mfaPending:unknown=false):string|null{
  if(!account.safeParse(id).success||typeof version!=="number"||!Number.isSafeInteger(version)||version<0||
    typeof authenticatedAt!=="number"||!Number.isSafeInteger(authenticatedAt)||authenticatedAt<=0||mfaPending!==false)return null
  return canonicalSas(["chatplus-sas-session-v1",id,version,authenticatedAt])
}
export function sasEffectiveExpiry(localDeadline:number,serverExpiry:number):number{
  if(!Number.isSafeInteger(localDeadline)||localDeadline<=0||!Number.isSafeInteger(serverExpiry)||serverExpiry<0)throw Error("Invalid verification deadline.")
  return serverExpiry===0?localDeadline:Math.min(localDeadline,serverExpiry)
}
