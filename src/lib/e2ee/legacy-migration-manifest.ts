import {z} from "zod"
import {legacyMigrationBatchSchema,type LegacyMigrationBatch} from "./legacy-migration-approval"
import {prepareLegacyMigrationPayload} from "./legacy-migration-contract"

const account=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).refine(v=>!v.includes("--"))
const sourceId=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const timestamp=z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const rowSchema=z.object({id:sourceId,senderId:account,receiverId:account,timestamp,text:z.string().min(1).max(500).refine(s=>!!s.trim())}).strict()
export const legacyMigrationManifestSchema=z.array(rowSchema).min(1).max(128)
export type LegacyMigrationManifest=z.infer<typeof legacyMigrationManifestSchema>
const compare=(a:LegacyMigrationManifest[number],b:LegacyMigrationManifest[number])=>a.timestamp-b.timestamp||(a.id<b.id?-1:a.id>b.id?1:0)

async function sha(value:unknown){
  const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(value))))
  return Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("")
}
type ManifestScope=Pick<LegacyMigrationBatch,"origin"|"participants"|"generation"|"activationId"|"roomId"|"migrationId"|"checkpoint">

// Browser-compatible canonical manifest. No local storage or network writes.
// All rows must be reviewed; no silent filtering or truncation.
export async function canonicalLegacyManifest(scope:ManifestScope,raw:unknown,now=Date.now()){
  const rows=legacyMigrationManifestSchema.parse(raw)
  const [a,b]=scope.participants.map(p=>p.accountId)
  if(a>=b||new Set(rows.map(r=>r.id)).size!==rows.length)throw Error("Invalid legacy manifest identities.")
  for(const row of rows){
    if(!((row.senderId===a&&row.receiverId===b)||(row.senderId===b&&row.receiverId===a))||row.timestamp>now)throw Error("Invalid legacy manifest row.")
    await prepareLegacyMigrationPayload({origin:scope.origin,actor:row.senderId,peer:row.receiverId,generation:scope.generation,activationId:scope.activationId,
      roomId:scope.roomId,migrationId:scope.migrationId,checkpoint:scope.checkpoint},row,now)
  }
  return [...rows].sort(compare)
}
export async function legacyManifestDigest(scope:ManifestScope,raw:unknown,now=Date.now()){
  const rows=await canonicalLegacyManifest(scope,raw,now)
  // Scoped digest includes the batch's keyed checkpoint and random ID.
  // It is not a standalone proof that the server supplied authentic history.
  return sha(["chatplus-legacy-manifest-v1",scope.origin,scope.participants.map(p=>p.accountId),scope.generation,scope.activationId,
    scope.roomId,scope.migrationId,scope.checkpoint,rows.map(r=>[r.id,r.senderId,r.receiverId,r.timestamp,r.text])])
}
export async function verifyLegacyManifest(rawBatch:unknown,rawManifest:unknown,now=Date.now()){
  const b=legacyMigrationBatchSchema.parse(rawBatch)
  if(now<b.issuedAt||now>=b.expiresAt)throw Error("Migration approval expired.")
  const rows=await canonicalLegacyManifest(b,rawManifest,now)
  if(rows.length!==b.messageCount||await legacyManifestDigest(b,rows,now)!==b.manifestDigest)throw Error("Migration manifest mismatch.")
  return rows
}


const reviewResponse=z.object({
  batch:legacyMigrationBatchSchema,manifest:legacyMigrationManifestSchema,
  approvedByMe:z.boolean(),approvedByPeer:z.boolean(),executionEnabled:z.literal(false),deliveryReady:z.literal(true).optional(),
}).strict()

// Supply pinned devices and the active room from local trusted state.
// Only expose the parsed snapshot after verification. Never persist it.
type ReviewContext=Pick<LegacyMigrationBatch,"origin"|"generation"|"activationId"|"roomId"> & {
  self:LegacyMigrationBatch["participants"][number]
  peer:LegacyMigrationBatch["participants"][number]
}
export async function verifyLegacyReviewResponse(raw:unknown,context:ReviewContext,clock=Date.now){
  const result=reviewResponse.safeParse(raw)
  if(!result.success)throw Error("Invalid migration review.")
  const {batch,manifest,approvedByMe,approvedByPeer,deliveryReady}=result.data
  if(deliveryReady&&(!approvedByMe||!approvedByPeer))throw Error("Invalid migration review.")
  if(context.self.accountId===context.peer.accountId||batch.origin!==context.origin||
    batch.generation!==context.generation||batch.activationId!==context.activationId||batch.roomId!==context.roomId)
    throw Error("Migration review scope changed.")
  for(const expected of [context.self,context.peer]){
    const actual=batch.participants.find(p=>p.accountId===expected.accountId)
    if(!actual||actual.deviceId!==expected.deviceId||actual.ed25519!==expected.ed25519||
      actual.curve25519!==expected.curve25519||actual.authVersion!==expected.authVersion)
      throw Error("Migration review identity changed.")
  }
  const start=clock()
  if(!Number.isSafeInteger(start))throw Error("Invalid review clock.")
  const rows=await verifyLegacyManifest(batch,manifest,start)
  const end=clock()
  if(!Number.isSafeInteger(end)||end<start||end>=batch.expiresAt)throw Error("Migration review expired.")
  return {batch,manifest:rows,approvedByMe,approvedByPeer,executionEnabled:false as const,deliveryReady}
}
