import {createHash,randomBytes} from "node:crypto"
import {db} from "../db"
import {conversationPolicyKey} from "./conversation-policy"
import {friendshipGenerationKey} from "./friendship-generation"
import {directRoomFor} from "./direct-message-policy"
import {stagingCutoverAllowed} from "./staging-cutover-policy"
import {legacyMigrationBatchSchema,LEGACY_MIGRATION_APPROVAL_TTL_MS,type LegacyMigrationBatch} from "./legacy-migration-approval"
import {verifyLegacyMigrationApprovals,verifyLegacyMigrationParticipantApproval} from "./legacy-migration-approval-policy"

const digest=(value:string)=>createHash("sha256").update(value).digest("hex")
const issuedPrefix="chatplus-legacy-approval-issued-v1:"
const consumedPrefix="chatplus-legacy-approval-consumed-v1:"
function keys(b:LegacyMigrationBatch){
  const [a,p]=b.participants.map(d=>d.accountId)
  return ["e2ee:legacy-approval-challenge:"+digest(JSON.stringify([b.origin,a,p])),
    conversationPolicyKey(a+"--"+p),friendshipGenerationKey(a,p),"user:"+a,"user:"+p,
    "e2ee:devices:"+digest(a),"e2ee:devices:"+digest(p),"user:"+a+":friends","user:"+p+":friends"]
}

// Single active challenge per disposable pair, with a permanent consumed
// marker. No effect on messages, consent, policy, or source history.
const legacyApprovalChallengeAtomic = `
local collecting=ARGV[1]=="review" or ARGV[1]=="submit"
if collecting then
  if #KEYS~=11 or #ARGV~=5 then return 0 end
elseif #KEYS~=9 or #ARGV~=2 then return 0 end
for _,key in ipairs(KEYS) do if string.sub(key,1,8)~="staging:" then return 0 end end
local action,raw=ARGV[1],ARGV[2]
local prefix="chatplus-legacy-approval-issued-v1:"
if #raw>4096 or string.sub(raw,1,#prefix)~=prefix then return 0 end
local ok,b=pcall(cjson.decode,string.sub(raw,#prefix+1))
if not ok or type(b)~="table" or type(b.participants)~="table" or #b.participants~=2 then return 0 end
local a,p=b.participants[1],b.participants[2]
if type(a)~="table" or type(p)~="table" or type(a.accountId)~="string" or type(p.accountId)~="string" or a.accountId>=p.accountId then return 0 end
if b.origin~="https://chatplus-git-staging-soumya100s-projects.vercel.app" or
  redis.call("EXISTS",KEYS[2])==1 or redis.call("GET",KEYS[3])~=b.generation or
  redis.call("SISMEMBER",KEYS[8],p.accountId)~=1 or redis.call("SISMEMBER",KEYS[9],a.accountId)~=1 then return 0 end
local clock=redis.call("TIME")
local now=tonumber(clock[1])*1000+math.floor(tonumber(clock[2])/1000)
if type(b.issuedAt)~="number" or type(b.expiresAt)~="number" or b.issuedAt>now or b.expiresAt<=now or b.expiresAt-b.issuedAt>120000 then return 0 end
local function current(userKey,registryKey,expected)
  local rawUser=redis.call("GET",userKey)
  if not rawUser then return false end
  local ok,u=pcall(cjson.decode,rawUser)
  if not ok or type(u)~="table" or u.id~=expected.accountId or
    (u.suspendedAt and u.suspendedAt~=cjson.null) or tonumber((u.auth or {}).sessionVersion or 0)~=expected.authVersion then return false end
  if redis.call("HLEN",registryKey)>64 then return false end
  local rows=redis.call("HGETALL",registryKey)
  local active=0
  for i=1,#rows,2 do
    local decoded,d=pcall(cjson.decode,rows[i+1])
    if not decoded or type(d)~="table" or d.deviceId~=rows[i] then return false end
    if d.revokedAt==cjson.null then
      active=active+1
      if d.deviceId~=expected.deviceId or d.ed25519~=expected.ed25519 or d.curve25519~=expected.curve25519 then return false end
    elseif type(d.revokedAt)~="number" then return false end
  end
  return active==1
end
if not current(KEYS[4],KEYS[6],a) or not current(KEYS[5],KEYS[7],p) then return 0 end
if collecting then
  if redis.call("GET",KEYS[1])~=raw or redis.call("PTTL",KEYS[1])<=0 then return 0 end
  local own,other
  if ARGV[3]==a.accountId and tonumber(ARGV[4])==a.authVersion then own,other=KEYS[10],KEYS[11]
  elseif ARGV[3]==p.accountId and tonumber(ARGV[4])==p.authVersion then own,other=KEYS[11],KEYS[10]
  else return 0 end
  local function validSignature(value)
    return not value or (#value==86 and string.match(value,"^[A-Za-z0-9+/]+$") and string.match(value,"[AQgw]$"))
  end
  local mine,theirs=redis.call("GET",own),redis.call("GET",other)
  if not validSignature(mine) or not validSignature(theirs) then return 0 end
  if action=="submit" then
    if not validSignature(ARGV[5]) or #ARGV[5]~=86 or (mine and mine~=ARGV[5]) then return 0 end
    if not mine then
      if not redis.call("SET",own,ARGV[5],"PX",b.expiresAt-now,"NX") then return 0 end
      mine=ARGV[5]
    end
  end
  return 1+(mine and 1 or 0)+(theirs and 2 or 0)
end
if action=="issue" then
  if redis.call("SET",KEYS[1],raw,"PX",b.expiresAt-now,"NX") then return 1 end
  return 0
end
if action~="consume" then return 0 end
if redis.call("GET",KEYS[1])~=raw or redis.call("PTTL",KEYS[1])<=0 then return 0 end
-- The application verified both signatures over this exact batch before EVAL.
-- Atomically replace the issued challenge with a permanent non-authorizing
-- consumption marker. No replay or fresh batch can use this pair again.
if redis.call("SET",KEYS[1],"chatplus-legacy-approval-consumed-v1:"..string.sub(raw,#prefix+1),"XX") then return 1 end
return 0
`;

type Candidate=Omit<LegacyMigrationBatch,"challenge"|"issuedAt"|"expiresAt">
function allowed(b:LegacyMigrationBatch){
  const [a,p]=b.participants.map(d=>d.accountId)
  return stagingCutoverAllowed(b.origin,a,p)&&directRoomFor(b.origin,a,p,b.generation,b.activationId)===b.roomId
}
// Internal only: caller must independently verify source accounting and
// participant review before issuing. No user-facing issuance endpoint.
export async function issueLegacyMigrationChallenge(candidate:Candidate){
  const now=Date.now()
  const b=legacyMigrationBatchSchema.parse({...candidate,challenge:randomBytes(16).toString("hex"),issuedAt:now,expiresAt:now+LEGACY_MIGRATION_APPROVAL_TTL_MS})
  if(!allowed(b))return null
  const result=await db.eval(legacyApprovalChallengeAtomic,keys(b),["issue",issuedPrefix+JSON.stringify(b)])
  return Number(result)===1?b:null
}
export async function consumeLegacyMigrationChallenge(rawBatch:unknown,approvals:unknown,current:Parameters<typeof verifyLegacyMigrationApprovals>[2]){
  const parsed=legacyMigrationBatchSchema.safeParse(rawBatch)
  if(!parsed.success||!allowed(parsed.data)||!verifyLegacyMigrationApprovals(parsed.data,approvals,current))return false
  const b=parsed.data
  return Number(await db.eval(legacyApprovalChallengeAtomic,keys(b),["consume",issuedPrefix+JSON.stringify(b)]))===1
}
// Non-authorizing inspection for future operator reconciliation. No
// automatic reissue or migration effect follows a consumed marker.
export async function inspectLegacyMigrationChallenge(rawBatch:unknown){
  const parsed=legacyMigrationBatchSchema.safeParse(rawBatch)
  if(!parsed.success||!allowed(parsed.data))return "unavailable" as const
  const b=parsed.data,raw=await db.get(keys(b)[0]),body=JSON.stringify(b)
  return raw===consumedPrefix+body?"consumed" as const:raw===issuedPrefix+body?"issued" as const:"unavailable" as const
}


// The staging rehearsal API can only review a pre-issued, operator-reviewed
// challenge and collect signatures. It cannot create or consume a batch.
export async function reviewLegacyMigrationChallenge(origin:string,actor:string,peer:string,authVersion:number,submission?:{challenge:string;approval:unknown}){
  if(process.env.E2EE_LEGACY_MIGRATION_APPROVAL_ENABLED!=="true"||!stagingCutoverAllowed(origin,actor,peer)||!Number.isSafeInteger(authVersion)||authVersion<0)return null
  const pair=[actor,peer].sort()
  const key="e2ee:legacy-approval-challenge:"+digest(JSON.stringify([origin,...pair]))
  const raw=await db.get(key)
  if(typeof raw!=="string"||!raw.startsWith(issuedPrefix)||raw.length>4096)return null
  const parsed=legacyMigrationBatchSchema.safeParse(JSON.parse(raw.slice(issuedPrefix.length)))
  if(!parsed.success)return null
  const b=parsed.data
  if(!allowed(b)||b.origin!==origin||b.participants[0].accountId!==pair[0]||b.participants[1].accountId!==pair[1]||
    !b.participants.some(p=>p.accountId===actor&&p.authVersion===authVersion)||raw!==issuedPrefix+JSON.stringify(b))return null
  let signature=""
  if(submission){
    if(submission.challenge!==b.challenge||!verifyLegacyMigrationParticipantApproval(b,submission.approval,actor,authVersion))return null
    signature=(submission.approval as {signature:string}).signature
  }
  const approvalKeys=b.participants.map(p=>"e2ee:legacy-approval-signature:"+digest(JSON.stringify([origin,...pair,b.challenge,p.accountId])))
  const result=Number(await db.eval(legacyApprovalChallengeAtomic,[...keys(b),...approvalKeys],[submission?"submit":"review",raw,actor,String(authVersion),signature]))
  if(![1,2,3,4].includes(result))return null
  return {batch:b,approvedByMe:result===2||result===4,approvedByPeer:result===3||result===4,executionEnabled:false as const}
}
