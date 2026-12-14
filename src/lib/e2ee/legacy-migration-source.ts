import {createHmac,timingSafeEqual} from "node:crypto"
import {z} from "zod"
import {legacyMigrationBatchSchema,type LegacyMigrationBatch} from "./legacy-migration-approval"
import {prepareLegacyMigrationPayload} from "./legacy-migration-contract"
import {legacyManifestDigest,verifyLegacyManifest,type LegacyMigrationManifest} from "./legacy-migration-manifest"

// Accept exact raw Redis rows and scores, never normalized application
// objects. Snapshot must originate from a bounded, authorized atomic read.
const snapshotSchema=z.object({
  generation:z.string().regex(/^[a-f0-9]{64}$/),left:z.array(z.string()).max(256),right:z.array(z.string()).max(256),
  outbox:z.tuple([z.literal(0),z.literal(0)]),watermark:z.string().max(16),issued:z.literal(false),
  now:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict()
export type LegacySourceSnapshot=z.infer<typeof snapshotSchema>
function parseSnapshot(raw:unknown){
  const s=snapshotSchema.parse(raw)
  if(s.left.length%2||s.right.length%2||(s.left.length+s.right.length)/2>128||
     [...s.left,...s.right].reduce((n,r)=>n+Buffer.byteLength(r),0)>1048576||
     (s.watermark!==""&&(!/^\d+$/.test(s.watermark)||!Number.isSafeInteger(Number(s.watermark))||Number(s.watermark)>s.now)))throw Error("Legacy source unavailable.")
  return s
}
type SourceScope=Pick<LegacyMigrationBatch,"origin"|"participants"|"generation"|"activationId"|"roomId"|"migrationId">
// Exactly the inventory HMAC format. Includes both aliases, raw scores,
// outbox counts and watermark; no unkeyed raw-source digest is exposed.
export function legacySourceCheckpoint(scope:SourceScope,raw:unknown,secret:string){
  const s=parseSnapshot(raw)
  const pair=scope.participants.map(p=>p.accountId)
  if(pair[0]>=pair[1]||s.generation!==scope.generation||!/^[a-f0-9]{64}$/.test(secret))throw Error("Legacy source scope unavailable.")
  return createHmac("sha256",Buffer.from(secret,"hex")).update(JSON.stringify(["chatplus-legacy-inventory-v1",scope.origin,pair,s.generation,s.left,s.right,s.outbox,s.watermark])).digest("hex")
}
export async function prepareLegacySourceManifest(scope:SourceScope,raw:unknown,secret:string){
  const s=parseSnapshot(raw),checkpoint=legacySourceCheckpoint(scope,s,secret)
  const seen=new Map<string,string>(),manifest:LegacyMigrationManifest=[]
  const [a,b]=scope.participants.map(p=>p.accountId)
  for(const rows of [s.left,s.right]){
    for(let i=0;i<rows.length;i+=2){
      const source=JSON.parse(rows[i])
      if(!source||typeof source!=="object"||!((source.senderId===a&&source.receiverId===b)||(source.senderId===b&&source.receiverId===a))||
         String(source.timestamp)!==rows[i+1])throw Error("Legacy source row mismatch.")
      const payload=await prepareLegacyMigrationPayload({origin:scope.origin,actor:source.senderId,peer:source.receiverId,generation:scope.generation,activationId:scope.activationId,roomId:scope.roomId,migrationId:scope.migrationId,checkpoint},source,s.now)
      const prior=seen.get(payload.original.id)
      if(prior!==undefined){
        if(prior!==rows[i])throw Error("Conflicting legacy source rows.")
        continue
      }
      seen.set(payload.original.id,rows[i])
      manifest.push({...payload.original,text:payload.body})
    }
  }
  const manifestDigest=await legacyManifestDigest({...scope,checkpoint},manifest,s.now)
  return {checkpoint,manifestDigest,messageCount:manifest.length,manifest}
}
export async function verifyLegacySourceManifest(rawBatch:unknown,rawSnapshot:unknown,secret:string){
  const b=legacyMigrationBatchSchema.parse(rawBatch),s=parseSnapshot(rawSnapshot)
  const prepared=await prepareLegacySourceManifest(b,s,secret)
  if(!timingSafeEqual(Buffer.from(prepared.checkpoint,"hex"),Buffer.from(b.checkpoint,"hex")))throw Error("Legacy inventory checkpoint changed.")
  return verifyLegacyManifest(b,prepared.manifest,s.now)
}
