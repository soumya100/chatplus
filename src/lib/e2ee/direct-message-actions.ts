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
// Project only authenticated rows that have been fetched and decrypted.
// Unloaded targets remain unresolved. This is not permanent erasure.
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
        row.actionLabel=target&&!target.removed?"Reply to a verified message in synchronized history":"Reply to an unavailable or unsynchronized message"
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
      row.actionLabel="Edit applied to verified message in synchronized history"
    }else{
      target.body=null
      target.removed=true
      row.actionLabel="Removal applied to verified message in synchronized history"
    }
    row.body=null
  }
  // Resolve reply previews only after applying removals and edits, so a
  // removed original is not re-exposed by its reply preview.
  for(const row of rows){
    if(row.status!=="decrypted"||row.action?.kind!=="reply")continue
    const target=originals.get(refKey(row.action.target))
    if(target&&target.sequence<row.sequence&&!target.removed&&target.body!==null)row.replyPreview=target.body.slice(0,120)
    else row.actionLabel="Reply to an unavailable, removed or unsynchronized message"
  }
  return rows
}

// Bounded, memory-only accumulation. The cursor advances across invisible
// rows as well as visible rows. Never mix observations from different device
// trust snapshots, and never silently accept a conflicting event identity.
export type DirectSyncRow=DirectActionView&{expiresAt:number}
export type DirectSyncWindow<T extends DirectSyncRow>={rows:T[];after:number;hasMore:boolean;trustStamp:string}
export type DirectSyncState<T extends DirectSyncRow>={rows:T[];cursor:number;hasMore:boolean;trustStamp:string}
export function mergeDirectSyncRows<T extends DirectSyncRow>(previous:readonly T[],incoming:readonly T[],now:number):T[]{
  const byId=new Map<string,T>(),bySequence=new Map<number,string>()
  for(const row of [...previous,...incoming]){
    if(row.expiresAt<=now)continue
    if(!Number.isSafeInteger(row.sequence)||row.sequence<1||!Number.isSafeInteger(row.expiresAt))throw Error("Invalid synchronized history row.")
    const old=byId.get(row.id),sequenceOwner=bySequence.get(row.sequence)
    if((sequenceOwner&&sequenceOwner!==row.id)||(old&&(old.sequence!==row.sequence||old.expiresAt!==row.expiresAt||(old.reference&&row.reference&&!sameDirectReference(old.reference,row.reference)))))throw Error("Conflicting encrypted history identity.")
    byId.set(row.id,row)
    bySequence.set(row.sequence,row.id)
  }
  if(byId.size>2048)throw Error("Synchronized history quota exceeded.")
  return [...byId.values()].sort((a,b)=>a.sequence-b.sequence)
}
export function advanceDirectSync<T extends DirectSyncRow>(previous:DirectSyncState<T>|undefined,startAfter:number,window:DirectSyncWindow<T>,now:number):DirectSyncState<T>{
  const same=previous?.trustStamp===window.trustStamp
  if(!window.trustStamp||startAfter!==(same?previous!.cursor:0)||!Number.isSafeInteger(window.after)||window.after<startAfter||(window.hasMore&&window.after===startAfter)||window.rows.some(row=>row.sequence<=startAfter||row.sequence>window.after))throw Error("Invalid synchronized history cursor or trust snapshot.")
  return {rows:mergeDirectSyncRows(same?previous!.rows:[],window.rows,now),cursor:window.after,hasMore:window.hasMore,trustStamp:window.trustStamp}
}
// Keep the visible page's identity/order but apply verified actions from
// other fetched pages. A refreshed row always supersedes its cached view.
export function projectDirectSyncedPage<T extends DirectSyncRow>(visible:readonly T[],synced:readonly T[],now:number){
  const all=projectDirectPage(mergeDirectSyncRows(synced,visible,now))
  const ids=new Set(visible.filter(row=>row.expiresAt>now).map(row=>row.id))
  return all.filter(row=>ids.has(row.id))
}
