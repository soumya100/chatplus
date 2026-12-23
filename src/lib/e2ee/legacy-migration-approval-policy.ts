import {createHash,createPublicKey,verify} from "node:crypto"
import {legacyMigrationBatchSchema,legacyMigrationApprovalSchema,legacyMigrationApprovalStatement} from "./legacy-migration-approval"
import {stagingCutoverAllowed} from "./staging-cutover-policy"

type CurrentParticipant={accountId:string;authVersion:number;devices:{deviceId:string;ed25519:string;curve25519:string;revokedAt:number|null}[]}
type CurrentMigrationContext={origin:string;generation:string;activationId:string;roomId:string;migrationId:string;checkpoint:string;manifestDigest:string;messageCount:number;challenge:string;participants:CurrentParticipant[]}

// Only a candidate verification helper. The caller must obtain the context
// from authoritative current state, independently verify source accounting,
// and atomically consume the challenge before performing any migration write.
export function verifyLegacyMigrationApprovals(rawBatch:unknown,rawApprovals:unknown,current:CurrentMigrationContext,now=Date.now(),env:Record<string,string|undefined>=process.env):boolean{
  try{
    const b=legacyMigrationBatchSchema.parse(rawBatch)
    if(!Number.isSafeInteger(now)||now<b.issuedAt||now>=b.expiresAt||!Array.isArray(rawApprovals)||rawApprovals.length!==2||
       current.participants.length!==2||!stagingCutoverAllowed(current.origin,b.participants[0].accountId,b.participants[1].accountId,env))return false
    for(const field of ["origin","generation","activationId","roomId","migrationId","checkpoint","manifestDigest","messageCount","challenge"] as const)
      if(b[field]!==current[field])return false
    const room="!chatplus-direct-"+createHash("sha256").update(JSON.stringify(["chatplus-e2ee-direct-room-v1",b.origin,...b.participants.map(p=>p.accountId),b.generation,b.activationId])).digest("hex")+":chatplus.invalid"
    if(room!==b.roomId)return false
    const approvals=rawApprovals.map(a=>legacyMigrationApprovalSchema.parse(a))
    for(const p of b.participants){
      const matches=current.participants.filter(c=>c.accountId===p.accountId)
      if(matches.length!==1)return false
      const c=matches[0],active=c.devices.filter(d=>d.revokedAt===null)
      // First pilot: single current device per account. Never accept a
      // partial audience or revoked/replaced identity.
      if(c.authVersion!==p.authVersion||active.length!==1)return false
      const d=active[0]
      if(d.deviceId!==p.deviceId||d.ed25519!==p.ed25519||d.curve25519!==p.curve25519)return false
      const signatures=approvals.filter(a=>a.accountId===p.accountId&&a.deviceId===p.deviceId)
      if(signatures.length!==1)return false
      const bytes=Buffer.from(signatures[0].signature,"base64")
      if(bytes.length!==64||bytes.toString("base64").replace(/=+$/,"")!==signatures[0].signature)return false
      const pub=createPublicKey({key:{kty:"OKP",crv:"Ed25519",x:Buffer.from(p.ed25519,"base64").toString("base64url")},format:"jwk"})
      if(!verify(null,Buffer.from(legacyMigrationApprovalStatement(b,p.accountId)),pub,bytes))return false
    }
    return true
  }catch{return false}
}

// Used only with a server-loaded challenge and an atomic current-state check.
export function verifyLegacyMigrationParticipantApproval(rawBatch:unknown,rawApproval:unknown,actor:string,authVersion:number){
  try{
    const b=legacyMigrationBatchSchema.parse(rawBatch),a=legacyMigrationApprovalSchema.parse(rawApproval)
    const p=b.participants.find(p=>p.accountId===actor)
    if(!p||a.accountId!==actor||a.deviceId!==p.deviceId||p.authVersion!==authVersion)return false
    const bytes=Buffer.from(a.signature,"base64")
    if(bytes.length!==64||bytes.toString("base64").replace(/=+$/,"")!==a.signature)return false
    const pub=createPublicKey({key:{kty:"OKP",crv:"Ed25519",x:Buffer.from(p.ed25519,"base64").toString("base64url")},format:"jwk"})
    return verify(null,Buffer.from(legacyMigrationApprovalStatement(b,actor)),pub,bytes)
  }catch{return false}
}
