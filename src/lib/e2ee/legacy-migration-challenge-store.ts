import {createHash,randomBytes} from "node:crypto"
import {db} from "../db"
import {conversationPolicyKey,legacyUploadWatermarkKey} from "./conversation-policy"
import {friendshipGenerationKey} from "./friendship-generation"
import {directRoomFor} from "./direct-message-policy"
import {stagingCutoverAllowed} from "./staging-cutover-policy"
import {legacyMigrationApprovalSchema,legacyMigrationBatchSchema,LEGACY_MIGRATION_APPROVAL_TTL_MS,type LegacyMigrationBatch} from "./legacy-migration-approval"
import {verifyLegacyMigrationApprovals,verifyLegacyMigrationParticipantApproval} from "./legacy-migration-approval-policy"
import {verifyLegacySourceManifest} from "./legacy-migration-source"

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
local issuing=ARGV[1]=="issue-snapshot" or ARGV[1]=="issue"
local consuming=ARGV[1]=="consume"
local delivery=ARGV[1]=="delivery-snapshot" or ARGV[1]=="delivery-review"
local collecting=delivery or consuming or issuing or ARGV[1]=="review" or ARGV[1]=="submit" or ARGV[1]=="source-snapshot"
if not collecting or #KEYS~=17 or #ARGV~=(consuming and 7 or 6) then return 0 end
for _,key in ipairs(KEYS) do if string.sub(key,1,8)~="staging:" then return 0 end end
local action,raw=ARGV[1],ARGV[2]
local prefix=delivery and "chatplus-legacy-approval-consumed-v1:" or "chatplus-legacy-approval-issued-v1:"
if #raw>4096 or string.sub(raw,1,#prefix)~=prefix then return 0 end
local ok,b=pcall(cjson.decode,string.sub(raw,#prefix+1))
if not ok or type(b)~="table" or type(b.participants)~="table" or #b.participants~=2 then return 0 end
local a,p=b.participants[1],b.participants[2]
if type(a)~="table" or type(p)~="table" or type(a.accountId)~="string" or type(p.accountId)~="string" or a.accountId>=p.accountId then return 0 end
if b.origin~="https://chatplus-git-staging-soumya100s-projects.vercel.app" or
  redis.call("GET",KEYS[3])~=b.generation or
  redis.call("SISMEMBER",KEYS[8],p.accountId)~=1 or redis.call("SISMEMBER",KEYS[9],a.accountId)~=1 then return 0 end
local clock=redis.call("TIME")
local now=tonumber(clock[1])*1000+math.floor(tonumber(clock[2])/1000)
if type(b.issuedAt)~="number" or type(b.expiresAt)~="number" or b.issuedAt>now or b.expiresAt<=now or b.expiresAt-b.issuedAt>120000 then return 0 end
-- Review is available only inside an already active direct pilot.
-- Do not activate, repair or rewrite a conversation policy here.
local policy=redis.call("GET",KEYS[2])
local policyPrefix="chatplus-e2ee-direct-v2:"
if not policy or #policy>2048 or redis.call("PTTL",KEYS[2])~=-1 or
   string.sub(policy,1,#policyPrefix)~=policyPrefix then return 0 end
local valid,room=pcall(cjson.decode,string.sub(policy,#policyPrefix+1))
if not valid or type(room)~="table" or room.version~=1 or room.mode~="encrypted-direct" or
   type(room.participants)~="table" or #room.participants~=2 or
   room.participants[1]~=a.accountId or room.participants[2]~=p.accountId or
   room.generation~=b.generation or type(room.activationId)~="string" or room.activationId~=b.activationId or
   type(room.roomId)~="string" or room.roomId~=b.roomId or type(room.activatedAt)~="number" or
   room.activatedAt<=0 or room.activatedAt%1~=0 or room.activatedAt>b.issuedAt then return 0 end
local fields=0
for _ in pairs(room) do fields=fields+1 end
if fields~=7 then return 0 end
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
  if issuing then
    if redis.call("EXISTS",KEYS[1],KEYS[10],KEYS[11])~=0 then return 0 end
  elseif delivery then
    if redis.call("GET",KEYS[1])~=raw or redis.call("PTTL",KEYS[1])~=-1 then return 0 end
  elseif redis.call("GET",KEYS[1])~=raw or redis.call("PTTL",KEYS[1])<=0 then return 0 end
  local own,other
  if ARGV[3]==a.accountId and tonumber(ARGV[4])==a.authVersion then own,other=KEYS[10],KEYS[11]
  elseif ARGV[3]==p.accountId and tonumber(ARGV[4])==p.authVersion then own,other=KEYS[11],KEYS[10]
  else return 0 end
  -- Bound both raw aliases, drain markers and exact score/member pairs.
  -- No history mutation and no approval effect on an unverified snapshot.
  if redis.call("ZCARD",KEYS[12])+redis.call("ZCARD",KEYS[13])>128 or
     redis.call("ZCARD",KEYS[14])~=0 or redis.call("ZCARD",KEYS[15])~=0 or redis.call("EXISTS",KEYS[17])~=0 then return 0 end
  local watermark=redis.call("GET",KEYS[16]) or ""
  if watermark~="" and (#watermark>16 or not string.match(watermark,"^%d+$") or tonumber(watermark)>now) then return 0 end
  local left=redis.call("ZRANGE",KEYS[12],0,-1,"WITHSCORES")
  local right=redis.call("ZRANGE",KEYS[13],0,-1,"WITHSCORES")
  local bytes=0
  for _,rows in ipairs({left,right}) do for _,value in ipairs(rows) do bytes=bytes+#value end end
  if bytes>1048576 then return 0 end
  if action=="delivery-snapshot" or action=="source-snapshot" or action=="issue-snapshot" then
    return "chatplus-legacy-source-v1:"..cjson.encode({left,right,watermark,tostring(now)})
  end
  if #ARGV[6]>6291456 then return 0 end
  local decoded,expected=pcall(cjson.decode,ARGV[6])
  local function sameRows(a,b)
    if type(b)~="table" or #a~=#b then return false end
    for i=1,#a do if a[i]~=b[i] then return false end end
    return true
  end
  if not decoded or type(expected)~="table" or #expected~=3 or expected[3]~=watermark or
     not sameRows(left,expected[1]) or not sameRows(right,expected[2]) then return 0 end
if action=="issue" then
  if redis.call("SET",KEYS[1],raw,"PX",b.expiresAt-now,"NX") then return 1 end
  return 0
end
  if delivery then return 4 end
  local function validSignature(value)
    return not value or (#value==86 and string.match(value,"^[A-Za-z0-9+/]+$") and string.match(value,"[AQgw]$"))
  end
  local mine,theirs=redis.call("GET",own),redis.call("GET",other)
  if not validSignature(mine) or not validSignature(theirs) then return 0 end
  if consuming then
    -- The verified signatures must still be the ones both browsers submitted.
    if own~=KEYS[10] or not mine or not theirs or mine~=ARGV[5] or theirs~=ARGV[7] or
       redis.call("PTTL",own)<=0 or redis.call("PTTL",other)<=0 then return 0 end
    if redis.call("SET",KEYS[1],"chatplus-legacy-approval-consumed-v1:"..string.sub(raw,#prefix+1),"XX") then return 1 end
    return 0
  end
  if action=="submit" then
    if not validSignature(ARGV[5]) or #ARGV[5]~=86 or (mine and mine~=ARGV[5]) then return 0 end
    if not mine then
      if not redis.call("SET",own,ARGV[5],"PX",b.expiresAt-now,"NX") then return 0 end
      mine=ARGV[5]
    end
  end
  return 1+(mine and 1 or 0)+(theirs and 2 or 0)
end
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
  if(process.env.E2EE_LEGACY_MIGRATION_APPROVAL_ENABLED!=="true"||!allowed(b))return null
  const raw=issuedPrefix+JSON.stringify(b),actor=b.participants[0]
  const checked=await checkedSource(b,raw,actor.accountId,actor.authVersion,true)
  if(!checked)return null
  const result=await db.eval(legacyApprovalChallengeAtomic,checked.allKeys,["issue",raw,actor.accountId,String(actor.authVersion),"",checked.expected])
  return Number(result)===1?b:null
}
export async function consumeLegacyMigrationChallenge(rawBatch:unknown,approvals:unknown,current:Parameters<typeof verifyLegacyMigrationApprovals>[2]){
  const parsed=legacyMigrationBatchSchema.safeParse(rawBatch)
  if(!parsed.success||!allowed(parsed.data)||!verifyLegacyMigrationApprovals(parsed.data,approvals,current))return false
  if(process.env.E2EE_LEGACY_MIGRATION_APPROVAL_ENABLED!=="true"||!Array.isArray(approvals))return false
  const b=parsed.data,actor=b.participants[0],raw=issuedPrefix+JSON.stringify(b)
  const signed=approvals.map(value=>legacyMigrationApprovalSchema.parse(value))
  const [first,second]=b.participants.map(p=>signed.find(a=>a.accountId===p.accountId)?.signature)
  if(!first||!second)return false
  const checked=await checkedSource(b,raw,actor.accountId,actor.authVersion,false)
  if(!checked)return false
  return Number(await db.eval(legacyApprovalChallengeAtomic,checked.allKeys,
    ["consume",raw,actor.accountId,String(actor.authVersion),first,checked.expected,second]))===1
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
  if(typeof raw!=="string"||raw.length>4096)return null
  const delivery=raw.startsWith(consumedPrefix)
  if(delivery&&(submission||process.env.E2EE_LEGACY_MIGRATION_DELIVERY_ENABLED!=="true"))return null
  const prefix=delivery?consumedPrefix:issuedPrefix
  if(!raw.startsWith(prefix))return null
  const parsed=legacyMigrationBatchSchema.safeParse(JSON.parse(raw.slice(prefix.length)))
  if(!parsed.success)return null
  const b=parsed.data
  if(!allowed(b)||b.origin!==origin||b.participants[0].accountId!==pair[0]||b.participants[1].accountId!==pair[1]||
    !b.participants.some(p=>p.accountId===actor&&p.authVersion===authVersion)||raw!==prefix+JSON.stringify(b))return null
  let signature=""
  if(submission){
    if(submission.challenge!==b.challenge||!verifyLegacyMigrationParticipantApproval(b,submission.approval,actor,authVersion))return null
    signature=(submission.approval as {signature:string}).signature
  }
  const checked=await checkedSource(b,raw,actor,authVersion,false)
  if(!checked)return null
  const {allKeys,manifest,expected}=checked
  // Verify the exact raw source again under the same transaction that
  // collects approval; do not trust a prior read or client-supplied digest.
  const result=Number(await db.eval(legacyApprovalChallengeAtomic,allKeys,[delivery?"delivery-review":submission?"submit":"review",raw,actor,String(authVersion),signature,expected]))
  if(delivery)return result===4?{batch:b,manifest,approvedByMe:true,approvedByPeer:true,executionEnabled:false as const,deliveryReady:true as const}:null
  if(![1,2,3,4].includes(result))return null
  return {batch:b,manifest,approvedByMe:result===2||result===4,approvedByPeer:result===3||result===4,executionEnabled:false as const}
}

async function checkedSource(b:LegacyMigrationBatch,raw:string,actor:string,authVersion:number,issuing:boolean){
  const pair=b.participants.map(p=>p.accountId)
  const approvalKeys=signatureKeys(b)
  const secret=process.env.E2EE_LEGACY_INVENTORY_HMAC_KEY||""
  if(!/^[a-f0-9]{64}$/.test(secret))return null
  const aliases=[pair.join("--"),[...pair].reverse().join("--")]
  const watermarkKey=legacyUploadWatermarkKey(aliases[0])
  const allKeys=[...keys(b),...approvalKeys,...aliases.map(id=>"chat:"+id+":messages"),...aliases.map(id=>"chat:"+id+":delivery:outbox"),watermarkKey,watermarkKey+":issued"]
  const response=await db.eval(legacyApprovalChallengeAtomic,allKeys,[issuing?"issue-snapshot":raw.startsWith(consumedPrefix)?"delivery-snapshot":"source-snapshot",raw,actor,String(authVersion),"",""])
  const prefix="chatplus-legacy-source-v1:"
  if(typeof response!=="string"||!response.startsWith(prefix)||response.length>6291456)return null
  // Redis cjson represents an empty array as an empty object.
  const asRows=(value:unknown)=>Array.isArray(value)?value:value&&typeof value==="object"&&Object.keys(value).length===0?[]:null
  let manifest
  let expected:string
  try{
    const snapshot=JSON.parse(response.slice(prefix.length))
    if(!Array.isArray(snapshot)||snapshot.length!==4)return null
    const left=asRows(snapshot[0]),right=asRows(snapshot[1]),watermark=snapshot[2],now=Number(snapshot[3])
    manifest=await verifyLegacySourceManifest(b,{generation:b.generation,left,right,outbox:[0,0],watermark,issued:false,now},secret)
    expected=JSON.stringify([left,right,watermark])
  }catch{return null}
  return {allKeys,manifest,expected}
}

function signatureKeys(b:LegacyMigrationBatch){
  const origin=b.origin,pair=b.participants.map(p=>p.accountId)
  return b.participants.map(p=>"e2ee:legacy-approval-signature:"+digest(JSON.stringify([origin,...pair,b.challenge,p.accountId])))
}

// Internal only. The operator supplies an independently checked destination
// context. Load both browser approvals without accepting client signatures.
export async function consumeStoredLegacyApprovals(rawBatch:unknown,current:Parameters<typeof verifyLegacyMigrationApprovals>[2]){
  const parsed=legacyMigrationBatchSchema.safeParse(rawBatch)
  if(!parsed.success||process.env.E2EE_LEGACY_MIGRATION_APPROVAL_ENABLED!=="true"||!allowed(parsed.data))return false
  const batch=parsed.data
  const signatures=await Promise.all(signatureKeys(batch).map(key=>db.get(key)))
  const approvals=batch.participants.map(({accountId,deviceId},i)=>({accountId,deviceId,signature:signatures[i]}))
  return consumeLegacyMigrationChallenge(batch,approvals,current)
}

// Provide only the consumed batch metadata for authenticated ciphertext
// readers. This is never a grant to send or to read the source transcript.
export async function consumedHistoryMetadata(origin:string,actor:string,peer:string,authVersion:number){
  if(process.env.E2EE_LEGACY_MIGRATION_DELIVERY_ENABLED!=="true"||!stagingCutoverAllowed(origin,actor,peer))return null
  const pair=[actor,peer].sort()
  const raw=await db.get("e2ee:legacy-approval-challenge:"+digest(JSON.stringify([origin,...pair])))
  if(typeof raw!=="string"||!raw.startsWith(consumedPrefix)||raw.length>4096)return null
  const result=legacyMigrationBatchSchema.safeParse(JSON.parse(raw.slice(consumedPrefix.length)))
  if(!result.success)return null
  const batch=result.data
  if(!allowed(batch)||batch.origin!==origin||batch.participants.some((p,i)=>p.accountId!==pair[i])||
    !batch.participants.some(p=>p.accountId===actor&&p.authVersion===authVersion)||
    raw!==consumedPrefix+JSON.stringify(batch))return null
  return {batch}
}
