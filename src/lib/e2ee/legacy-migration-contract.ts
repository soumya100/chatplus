import {z} from "zod"

// Isolated migration protocol candidate. NOT connected to a live route or
// composer. Historical plaintext is not retroactively authenticated by E2EE.
export const LEGACY_MIGRATION_EVENT_TYPE="io.chatplus.e2ee.legacy_import.v1"
const account=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).refine(v=>!v.includes("--"))
const id=z.string().regex(/^[a-f0-9]{32}$/)
const hash=z.string().regex(/^[a-f0-9]{64}$/)
const timestamp=z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const sourceId=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const scopeSchema=z.object({
  origin:z.literal("https://chatplus-git-staging-soumya100s-projects.vercel.app"),
  actor:account,peer:account,generation:hash,activationId:id,migrationId:id,checkpoint:hash,
  roomId:z.string().regex(/^!chatplus-direct-[a-f0-9]{64}:chatplus\.invalid$/),
}).strict().refine(s=>s.actor!==s.peer)
export type LegacyMigrationScope=z.infer<typeof scopeSchema>
// Deliberately support only unmodified, non-expiring text. Unknown fields
// and attachments, relations, edits, tombstones or expiry must not be dropped.
const sourceSchema=z.object({
  id:sourceId,senderId:account,receiverId:account,text:z.string().min(1).max(500).refine(s=>!!s.trim()),timestamp,
  clientRequestId:z.string().min(8).max(128).optional(),
  senderName:z.string().max(256).optional(),senderImg:z.string().max(16384).optional(),
  status:z.literal("sent").optional(),isSeen:z.boolean().optional(),seenAt:timestamp.optional(),
}).strict()
const payloadSchema=z.object({
  version:z.literal(1),kind:z.literal("legacy-import"),
  migrationId:id,checkpoint:hash,generation:hash,activationId:id,eventId:id,
  original:z.object({id:sourceId,senderId:account,receiverId:account,timestamp}).strict(),
  body:z.string().min(1).max(500).refine(s=>!!s.trim()),
}).strict()
export type LegacyMigrationPayload=z.infer<typeof payloadSchema>
async function digest(value:unknown){
  const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(value))))
  return Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("")
}
async function validatedScope(raw:LegacyMigrationScope){
  const s=scopeSchema.parse(raw)
  const room="!chatplus-direct-"+await digest(["chatplus-e2ee-direct-room-v1",s.origin,...[s.actor,s.peer].sort(),s.generation,s.activationId])+":chatplus.invalid"
  if(room!==s.roomId)throw Error("Migration destination mismatch.")
  return s
}
async function eventIdentity(s:LegacyMigrationScope,originalId:string){
  // A stable random migration ID scopes retries without hashing message
  // content. Retain this ID and checkpoint together; never mint a new batch
  // to retry a changed source. Cross-batch deduplication is not implemented.
  return (await digest(["chatplus-legacy-import-event-v1",s.origin,s.generation,s.activationId,s.migrationId,s.actor,s.peer,originalId])).slice(0,32)
}
export async function prepareLegacyMigrationPayload(scope:LegacyMigrationScope,raw:unknown,now=Date.now()):Promise<LegacyMigrationPayload>{
  const s=await validatedScope(scope),source=sourceSchema.parse(raw)
  if(source.senderId!==s.actor||source.receiverId!==s.peer||source.timestamp>now)throw Error("Only the current author can prepare a legacy import.")
  // Do not trim or truncate historical text. Display profile, delivery and
  // read-state metadata are intentionally not carried into the new event.
  return payloadSchema.parse({version:1,kind:"legacy-import",migrationId:s.migrationId,checkpoint:s.checkpoint,generation:s.generation,activationId:s.activationId,
    eventId:await eventIdentity(s,source.id),original:{id:source.id,senderId:source.senderId,receiverId:source.receiverId,timestamp:source.timestamp},body:source.text})
}
export async function validateLegacyMigrationPayload(scope:LegacyMigrationScope,raw:unknown,authenticatedSender:string,eventId:string,now=Date.now()){
  const s=await validatedScope(scope),p=payloadSchema.parse(raw)
  if(authenticatedSender!==s.actor||p.original.senderId!==authenticatedSender||p.original.receiverId!==s.peer||
    p.original.timestamp>now||p.migrationId!==s.migrationId||p.checkpoint!==s.checkpoint||p.generation!==s.generation||p.activationId!==s.activationId||
    p.eventId!==eventId||p.eventId!==await eventIdentity(s,p.original.id))throw Error("Legacy import provenance mismatch.")
  return p
}
const expectationSchema=z.object({eventId:id,fingerprint:hash}).strict()
const receiptSchema=z.discriminatedUnion("state",[
  z.object({state:z.literal("unknown"),eventId:id}).strict(),
  z.object({state:z.literal("accepted"),eventId:id,fingerprint:hash,sequence:z.number().int().positive().max(1000000000000)}).strict(),
])
// Call only for the response of a separately authenticated exact-event
// receipt request. "Unknown" is never proof of non-delivery or permission
// to re-encrypt. No network request or journal transition is performed here.
export function reconcileLegacyMigrationReceipt(expected:unknown,raw:unknown){
  const e=expectationSchema.parse(expected),r=receiptSchema.parse(raw)
  if(r.eventId!==e.eventId||(r.state==="accepted"&&r.fingerprint!==e.fingerprint))throw Error("Migration receipt mismatch.")
  return r
}

const journalBinding=z.object({eventId:id,checkpoint:hash,manifestDigest:hash,deviceId:z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  senderKey:z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/)}).strict()
const journalKey=z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/)
const encrypted=z.object({algorithm:z.literal("m.megolm.v1.aes-sha2"),device_id:journalBinding.shape.deviceId,
  sender_key:journalKey,session_id:journalKey,ciphertext:z.string().min(1).max(8192).regex(/^[A-Za-z0-9+/]+={0,2}$/)}).strict()
const reservation=z.object({binding:journalBinding,token:id,state:z.literal("reserved")}).strict()
const pending=reservation.extend({state:z.literal("pending"),content:encrypted,fingerprint:hash})
const accepted=reservation.extend({state:z.literal("accepted"),fingerprint:hash,sequence:z.number().int().positive().max(1000000000000)})
const entry=z.discriminatedUnion("state",[reservation,pending,accepted])
export type MigrationJournalEntry=z.infer<typeof entry>
export type MigrationJournalBinding=z.infer<typeof journalBinding>
export type MigrationJournalAction={kind:"reserve";token:string}|{kind:"stage";token:string;content:unknown;fingerprint:string}|
  {kind:"receipt";receipt:unknown}|{kind:"read"}

// Only the successful reservation caller may encrypt. A recovered
// reservation is ambiguous and must block automatic re-encryption.
export function migrationTransition(input:MigrationJournalBinding,previous:unknown,action:MigrationJournalAction){
  const binding=journalBinding.parse(input)
  if(previous===undefined){
    if(action.kind==="read")return undefined
    if(action.kind!=="reserve")throw Error("Migration reservation required.")
    return reservation.parse({binding,state:"reserved",token:action.token})
  }
  const old=entry.parse(previous)
  if(JSON.stringify(old.binding)!==JSON.stringify(binding))throw Error("Migration binding changed.")
  if(old.state==="pending"&&(old.content.device_id!==binding.deviceId||old.content.sender_key!==binding.senderKey))
    throw Error("Migration ciphertext identity changed.")
  if(action.kind==="read")return old
  if(action.kind==="stage"&&old.state==="reserved"&&old.token===action.token){
    const content=encrypted.parse(action.content)
    if(content.device_id!==binding.deviceId||content.sender_key!==binding.senderKey)throw Error("Migration ciphertext identity changed.")
    return pending.parse({...old,state:"pending",content,fingerprint:action.fingerprint})
  }
  if(action.kind==="receipt"&&old.state!=="reserved"){
    const receipt=reconcileLegacyMigrationReceipt({eventId:binding.eventId,fingerprint:old.fingerprint},action.receipt)
    if(receipt.state==="unknown")return old
    if(old.state==="accepted"&&old.sequence!==receipt.sequence)throw Error("Migration sequence changed.")
    return accepted.parse({binding,token:old.token,state:"accepted",fingerprint:old.fingerprint,sequence:receipt.sequence})
  }
  throw Error("Migration transition blocked.")
}
