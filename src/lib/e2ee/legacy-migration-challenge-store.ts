import {createHash,randomBytes} from "node:crypto"
import {db} from "../db"
import {conversationPolicyKey} from "./conversation-policy"
import {friendshipGenerationKey} from "./friendship-generation"
import {directRoomFor} from "./direct-message-policy"
import {stagingCutoverAllowed} from "./staging-cutover-policy"
import {legacyMigrationBatchSchema,LEGACY_MIGRATION_APPROVAL_TTL_MS,type LegacyMigrationBatch} from "./legacy-migration-approval"
import {verifyLegacyMigrationApprovals} from "./legacy-migration-approval-policy"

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
if #KEYS~=9 or #ARGV~=2 then return 0 end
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
