import {z} from "zod"
import {messageRecipientsSchema,siblingRecipientsSchema,megolmCiphertextSchema,EXPERIMENTAL_MESSAGE_RETENTION_MS} from "./message-contract"

export const DIRECT_OUTBOX_LIMIT=10
const timestamp=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const message=z.object({
  eventId:z.string().regex(/^[a-f0-9]{32}$/),createdAt:timestamp.positive(),
  recipients:messageRecipientsSchema,ownRecipients:siblingRecipientsSchema,content:megolmCiphertextSchema
}).strict()
export type QueuedDirectMessage=z.infer<typeof message>
const entry=z.object({message,attempts:z.number().int().min(0).max(16),nextAttemptAt:timestamp}).strict()
const schema=z.object({version:z.literal(1),entries:z.array(entry).min(1).max(DIRECT_OUTBOX_LIMIT)}).strict().superRefine((queue,ctx)=>{
  if(new Set(queue.entries.map(e=>e.message.eventId)).size!==queue.entries.length)ctx.addIssue({code:z.ZodIssueCode.custom,message:"Duplicate outbox event"})
})
export type DirectOutbox=z.infer<typeof schema>
// Existing single ciphertext journals migrate without changing the message,
// sender identity, timestamps or exact retry fingerprint. Corruption blocks.
export function readDirectOutbox(raw:unknown):DirectOutbox|undefined{
  if(raw===undefined)return undefined
  const old=message.safeParse(raw)
  if(old.success)return {version:1,entries:[{message:old.data,attempts:0,nextAttemptAt:0}]}
  return schema.parse(raw)
}
export function appendDirectOutbox(current:DirectOutbox|undefined,pending:QueuedDirectMessage,now:number):DirectOutbox{
  if(pending.createdAt>now||pending.createdAt+EXPERIMENTAL_MESSAGE_RETENTION_MS<=now)throw Error("New ciphertext timestamp is invalid.")
  if(current&&current.entries.some(e=>e.message.createdAt>now||e.message.createdAt+EXPERIMENTAL_MESSAGE_RETENTION_MS<=now))throw Error("An invalid or expired ciphertext blocks ordered delivery.")
  return schema.parse({version:1,entries:[...(current?.entries??[]),{message:pending,attempts:0,nextAttemptAt:0}]})
}
export function removeDirectHead(current:DirectOutbox,expectedId:string):DirectOutbox|undefined{
  if(current.entries[0]?.message.eventId!==expectedId)throw Error("Outbox head changed.")
  const entries=current.entries.slice(1)
  return entries.length?{version:1,entries}:undefined
}
// Reserve a durable attempt before network IO. A crash or lost response
// cannot cause a retry storm. Explicit retries may bypass this schedule.
export function reserveDirectAttempt(current:DirectOutbox,now:number):DirectOutbox|undefined{
  const head=current.entries[0]
  if(head.nextAttemptAt>now)return undefined
  const attempts=Math.min(16,head.attempts+1)
  const delay=Math.min(300000,15000*2**Math.min(attempts-1,5))
  return {version:1,entries:[{...head,attempts,nextAttemptAt:now+delay},...current.entries.slice(1)]}
}
export function canAppendDirectOutbox(current:DirectOutbox|undefined,now:number,peer:QueuedDirectMessage["recipients"],siblings:QueuedDirectMessage["ownRecipients"],deviceId:string,senderKey:string,sessionId:string){
  return !current||(current.entries.length<DIRECT_OUTBOX_LIMIT&&current.entries.every(({message:m})=>
    m.createdAt<=now&&m.createdAt+EXPERIMENTAL_MESSAGE_RETENTION_MS>now&&JSON.stringify(m.recipients)===JSON.stringify(peer)&&JSON.stringify(m.ownRecipients)===JSON.stringify(siblings)&&m.content.device_id===deviceId&&m.content.sender_key===senderKey&&m.content.session_id===sessionId))
}

// References only. Held ciphertext stays in separate, expiring records.
// Corruption must never allow an overwrite or a retry.
export const heldDirectIndex=z.object({
  expiresAt:timestamp,
  items:z.array(z.object({
    eventId:z.string().regex(/^[a-f0-9]{32}$/),
    fingerprint:z.string().regex(/^[a-f0-9]{64}$/),
    createdAt:timestamp,expiresAt:timestamp,
  }).strict()).min(1).max(2048),
}).strict().refine(value=>new Set(value.items.map(item=>item.eventId)).size===value.items.length&&
  value.expiresAt===Math.max(...value.items.map(item=>item.expiresAt)))
