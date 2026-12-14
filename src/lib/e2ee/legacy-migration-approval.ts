import {z} from "zod"

// Candidate protocol for an explicitly reviewed disposable staging batch.
// These statements alone do not authorize a route or activate encryption.
export const LEGACY_MIGRATION_APPROVAL_TTL_MS=120000
const account=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).refine(v=>!v.includes("--"))
const id=z.string().regex(/^[a-f0-9]{32}$/)
const hash=z.string().regex(/^[a-f0-9]{64}$/)
const key=z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/)
const timestamp=z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const identity=z.object({accountId:account,deviceId:z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),ed25519:key,curve25519:key,
  authVersion:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)}).strict()
export const legacyMigrationBatchSchema=z.object({
  origin:z.literal("https://chatplus-git-staging-soumya100s-projects.vercel.app"),
  participants:z.tuple([identity,identity]),generation:hash,activationId:id,migrationId:id,checkpoint:hash,manifestDigest:hash,
  roomId:z.string().regex(/^!chatplus-direct-[a-f0-9]{64}:chatplus\.invalid$/),
  messageCount:z.number().int().min(1).max(128),challenge:id,issuedAt:timestamp,expiresAt:timestamp,
}).strict().superRefine((b,ctx)=>{
  const [a,p]=b.participants
  if(a.accountId>=p.accountId||a.ed25519===p.ed25519||a.curve25519===p.curve25519||
    b.expiresAt<=b.issuedAt||b.expiresAt-b.issuedAt>LEGACY_MIGRATION_APPROVAL_TTL_MS)
    ctx.addIssue({code:"custom",message:"Invalid migration batch scope"})
})
export type LegacyMigrationBatch=z.infer<typeof legacyMigrationBatchSchema>
export const legacyMigrationApprovalSchema=z.object({accountId:account,deviceId:identity.shape.deviceId,
  signature:z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]$/)}).strict()
export type LegacyMigrationApproval=z.infer<typeof legacyMigrationApprovalSchema>
export function legacyMigrationApprovalStatement(raw:LegacyMigrationBatch,signer:string){
  const b=legacyMigrationBatchSchema.parse(raw)
  const own=b.participants.find(p=>p.accountId===signer)
  if(!own)throw Error("Not a migration participant.")
  return JSON.stringify(["chatplus-legacy-import-approval-v1",b.origin,b.participants.map(p=>[p.accountId,p.deviceId,p.ed25519,p.curve25519,p.authVersion]),
    b.generation,b.activationId,b.roomId,b.migrationId,b.checkpoint,b.manifestDigest,b.messageCount,b.challenge,b.issuedAt,b.expiresAt,own.accountId,own.deviceId])
}
