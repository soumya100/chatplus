import {z} from "zod"
import {testMessageContent} from "./message-contract"

// Relation data lives only inside the authenticated Megolm payload. The
// server sees the same ciphertext schema and cannot inspect these fields.
const account=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).refine(v=>!v.includes("--"))
const device=z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const id=z.string().regex(/^[a-f0-9]{32}$/)
export const directReferenceSchema=z.object({activationId:id,senderAccountId:account,senderDeviceId:device,eventId:id,fingerprint:z.string().regex(/^[a-f0-9]{64}$/)}).strict()
export type DirectReference=z.infer<typeof directReferenceSchema>
const actionSchema=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("reply"),target:directReferenceSchema}).strict(),
  z.object({kind:z.literal("edit"),target:directReferenceSchema}).strict(),
  z.object({kind:z.literal("remove"),target:directReferenceSchema}).strict(),
  // A forwarded copy deliberately carries no original account, room or
  // device provenance. It is a new message authored by the forwarder.
  z.object({kind:z.literal("forward")}).strict(),
])
export type DirectAction=z.infer<typeof actionSchema>
const relationContent=z.object({msgtype:z.literal("m.text"),body:z.string().max(500),chatplus_event_id:id,chatplus_action:actionSchema}).strict().superRefine((value,ctx)=>{
  if(value.chatplus_action.kind==="remove"?value.body!=="":!value.body.trim())ctx.addIssue({code:z.ZodIssueCode.custom,message:"Invalid action body"})
})
export function parseDirectPlaintext(raw:unknown,actor:string,activationId:string,eventId:string){
  const legacy=testMessageContent.safeParse(raw)
  if(legacy.success){
    if(legacy.data.chatplus_event_id!==eventId)throw Error("Encrypted event identity mismatch.")
    return {body:legacy.data.body,action:undefined}
  }
  const content=relationContent.parse(raw)
  const action=content.chatplus_action
  if(content.chatplus_event_id!==eventId)throw Error("Encrypted event identity mismatch.")
  if("target" in action){
    const ref=action.target
    if(ref.activationId!==activationId||(ref.eventId===eventId&&ref.senderAccountId===actor))throw Error("Invalid encrypted relation scope.")
    if((action.kind==="edit"||action.kind==="remove")&&ref.senderAccountId!==actor)throw Error("Only the authenticated author can change a message.")
  }
  return {body:content.body,action}
}
export function makeDirectPlaintext(actor:string,activationId:string,eventId:string,text:string,action?:DirectAction){
  const raw={msgtype:"m.text",body:text.trim(),chatplus_event_id:eventId,...(action?{chatplus_action:action}:{})}
  parseDirectPlaintext(raw,actor,activationId,eventId)
  return raw
}
export type DirectActionView={id:string;sequence:number;body:string|null;status:"decrypted"|"unavailable";reference?:DirectReference;action?:DirectAction}
const refKey=(r:DirectReference)=>JSON.stringify([r.activationId,r.senderAccountId,r.senderDeviceId,r.eventId,r.fingerprint])
export function sameDirectReference(a:DirectReference,b:DirectReference){return refKey(a)===refKey(b)}
// A bounded page projection, not global redaction. Unloaded targets remain
// unresolved and actions stay visible as append-only records. Do not pretend
// old pages, recipients' backups or previously delivered plaintext are erased.
export function projectDirectPage<T extends DirectActionView>(items:readonly T[]):(T&{edited?:boolean;removed?:boolean;actionLabel?:string;replyPreview?:string})[]{
  const rows=items.map(item=>({...item})) as (T&{edited?:boolean;removed?:boolean;actionLabel?:string;replyPreview?:string})[]
  const originals=new Map<string,typeof rows[number]>()
  for(const row of [...rows].sort((a,b)=>a.sequence-b.sequence)){
    if(row.status!=="decrypted"||!row.reference)continue
    const action=row.action
    if(!action||action.kind==="forward"||action.kind==="reply"){
      if(action?.kind==="forward")row.actionLabel="Forwarded copy"
      if(action?.kind==="reply"){
        const target=originals.get(refKey(action.target))
        row.actionLabel=target&&!target.removed?"Reply to a verified message on this page":"Reply to an unavailable or earlier-page message"
      }
      originals.set(refKey(row.reference),row)
      continue
    }
    const target=originals.get(refKey(action.target))
    const authorized=row.reference.activationId===action.target.activationId&&row.reference.senderAccountId===action.target.senderAccountId
    if(!authorized||!target||target.sequence>=row.sequence||target.removed){
      row.actionLabel=authorized?"Unapplied "+(action.kind==="edit"?"edit":"removal")+" event: original unavailable or already removed":"Invalid message action"
      // Never render an unvalidated replacement as an original message.
      row.body=null
      continue
    }
    if(action.kind==="edit"){
      target.body=row.body
      target.edited=true
      row.actionLabel="Edit applied to verified message on this page"
    }else{
      target.body=null
      target.removed=true
      row.actionLabel="Removal applied to verified message on this page"
    }
    row.body=null
  }
  // Resolve reply previews only after applying removals and edits, so a
  // removed original is not re-exposed by its reply preview.
  for(const row of rows){
    if(row.status!=="decrypted"||row.action?.kind!=="reply")continue
    const target=originals.get(refKey(row.action.target))
    if(target&&target.sequence<row.sequence&&!target.removed&&target.body!==null)row.replyPreview=target.body.slice(0,120)
    else row.actionLabel="Reply to an unavailable, removed or earlier-page message"
  }
  return rows
}
