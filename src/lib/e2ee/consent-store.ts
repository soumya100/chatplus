import {createHash,randomBytes} from "node:crypto"
import {db} from "../db"
import {listRegisteredDevices} from "./device-store"
import {friendshipGenerationKey} from "./friendship-generation"
import {conversationPolicyKey,legacyUploadWatermarkKey} from "./conversation-policy"
import {CONSENT_TTL_MS,consentStatusSchema,type ConsentRequest} from "./consent-contract"
import {verifyConsent,verifyReadinessConfirmations} from "./consent-policy"
import {experimentalRoomFor} from "./message-policy"
import {directRoomFor} from "./direct-message-policy"
import {stagingCutoverAllowed,productionCutoverAllowed} from "./staging-cutover-policy"
import {matrixUserForAccount} from "./prekey-policy"

const digest=(value:string)=>createHash("sha256").update(value).digest("hex")
const registry=(id:string)=>"e2ee:devices:"+digest(id)

// Ordinary consent never mutates the persistent deny-plaintext latch.
// Only the explicit bilateral, environment-bound cutover branch may SET NX;
// no branch can delete, replace or expire the latch (KEYS[9]).
const consentAtomic = `
-- chatplus-e2ee-consent-v1
local KEYS={unpack(KEYS)}
local aRaw=redis.call("GET",KEYS[1])
local bRaw=redis.call("GET",KEYS[2])
if not aRaw or not bRaw then return {0,"{}"} end
local a=cjson.decode(aRaw)
local b=cjson.decode(bRaw)
local actor=ARGV[1]
local peer=ARGV[2]
local version=tonumber(ARGV[3])
local peerVersion=tonumber((b.auth or {}).sessionVersion or 0)
if actor==peer or a.id~=actor or b.id~=peer or
  (a.suspendedAt and a.suspendedAt~=cjson.null) or (b.suspendedAt and b.suspendedAt~=cjson.null) or
  tonumber((a.auth or {}).sessionVersion or 0)~=version then return {0,"{}"} end
if redis.call("SISMEMBER",KEYS[5],peer)~=1 or redis.call("SISMEMBER",KEYS[6],actor)~=1 then return {0,"{}"} end
local function active(key,id,ed,curve)
  local raw=redis.call("HGET",key,id)
  if not raw then return false end
  local d=cjson.decode(raw)
  return d.deviceId==id and d.ed25519==ed and d.curve25519==curve and (not d.revokedAt or d.revokedAt==cjson.null)
end
if not active(KEYS[3],ARGV[4],ARGV[5],ARGV[6]) then return {0,"{}"} end
local action=ARGV[7]
if action~="initialize-friendship" and action~="status" and action~="propose" and action~="accept" and action~="cancel" and action~="attest" and action~="readiness-context" and action~="invalidate" and action~="approve-preparation" and action~="commit-staging-pilot" and action~="commit-production-direct" then return {0,"{}"} end
local stagingPilot=ARGV[22]=="staging-only"
if stagingPilot then
  for _,key in ipairs(KEYS) do
    if string.sub(key,1,8)~="staging:" then stagingPilot=false;break end
  end
end
local productionDirect=ARGV[22]=="production-direct" and KEYS[1]=="user:"..actor and KEYS[2]=="user:"..peer
if productionDirect then
  for _,key in ipairs(KEYS) do
    if string.sub(key,1,8)=="staging:" then productionDirect=false;break end
  end
end
if action=="commit-production-direct" and not productionDirect then return {0,"{}"} end
if action=="commit-staging-pilot" and not stagingPilot then return {0,"{}"} end
-- Signed epoch, never a server-selected replacement for an old approval.
local generation=redis.call("GET",KEYS[10]) or ""
if generation~=ARGV[14] then return {0,"{}"} end
-- Use Redis server time for security decisions, not the caller's clock.
-- The signed request timestamp is validated in verifyConsent before this script.
local clock=redis.call("TIME")
local now=tonumber(clock[1])*1000+math.floor(tonumber(clock[2])/1000)
local signedAt=tonumber(ARGV[8])
if not signedAt or signedAt~=math.floor(signedAt) or math.abs(now-signedAt)>60000 then return {0,"{}"} end
if not redis.call("SET",KEYS[7],"1","EX",180,"NX") then return {-1,"{}"} end
local offer=ARGV[9]
local function rosterMatches(key,expected)
  if type(expected)~="table" or #expected<1 or #expected>10 then return false end
  local byId={}
  for _,d in ipairs(expected) do
    if byId[d.deviceId] then return false end
    byId[d.deviceId]=d
  end
  local rows=redis.call("HGETALL",key)
  local count=0
  for i=1,#rows,2 do
    local d=cjson.decode(rows[i+1])
    if not d.revokedAt or d.revokedAt==cjson.null then
      local e=byId[rows[i]]
      if not e or d.deviceId~=rows[i] or e.ed25519~=d.ed25519 or e.curve25519~=d.curve25519 then return false end
      count=count+1
    end
  end
  return count==#expected
end
local function registryFor(id)
  if id==actor then return KEYS[3] elseif id==peer then return KEYS[4] end
  return nil
end
-- A signed, explicit setup step for pre-generation friendships. Never
-- replace an epoch or orphan existing consent or retained test messages.
if action=="initialize-friendship" then
  if generation~="" or redis.call("EXISTS",KEYS[9])==1 then return {-4,"{}"} end
  local candidate=ARGV[23]
  if not candidate or #candidate~=64 or not string.match(candidate,"^[0-9a-f]+$") then return {0,"{}"} end
  local history=KEYS[#KEYS]
  if redis.call("EXISTS",KEYS[8],history)~=0 then return {-6,"{}"} end
  generation=candidate
end
local raw=redis.call("GET",KEYS[8])
local current=raw and cjson.decode(raw) or nil
if current then
  local pKey=registryFor(current.proposedBy)
  local qKey=registryFor(current.proposedTo)
  local pVersion=current.proposedBy==actor and version or peerVersion
  local qVersion=current.proposedTo==actor and version or peerVersion
  if current.protocolVersion~=2 or current.friendshipGeneration~=generation or not pKey or not qKey or pKey==qKey or tonumber(current.expiresAt)<=now or
    tonumber(current.proposerVersion)~=pVersion or tonumber(current.peerVersion)~=qVersion or
    not rosterMatches(pKey,current.proposerRoster) or not rosterMatches(qKey,current.peerRoster) then
    redis.call("DEL",KEYS[8])
    current=nil
  end
end
-- Old agreed records lack a server epoch. Discard only their readiness,
-- never the consent or the persistent deny-plaintext latch.
local function resetPreparation()
  current.activationRevision=ARGV[17]
  current.activationApprovals=nil
  current.pilotApprovals=nil
end
local function saveCurrent()
  redis.call("SET",KEYS[8],cjson.encode(current),"PX",math.max(1,tonumber(current.expiresAt)-now))
end
local function resetReadiness()
  resetPreparation()
  current.readinessEpoch=ARGV[17]
  current.attestations=nil
  current.siblingAttestations=nil
  current.directAttestations=nil
  current.directSiblingAttestations=nil
  current.directAttestedRoom=nil
  redis.call("SET",KEYS[8],cjson.encode(current),"PX",math.max(1,tonumber(current.expiresAt)-now))
end
if current and current.state=="agreed" and (type(current.readinessEpoch)~="string" or #current.readinessEpoch~=32) then resetReadiness() end
if current and current.state=="agreed" and (type(current.activationRevision)~="string" or #current.activationRevision~=32) then
  resetPreparation()
  saveCurrent()
end
-- Read only: KEYS[11..14] contain both legacy aliases and outboxes;
-- KEYS[15..] are explicit bundle keys. Never construct Redis keys in Lua.
local function allPublished()
  if not current or current.state~="agreed" then return false end
  local index=cjson.decode(ARGV[13])
  if #KEYS~=15+#index then return false end
  local function published(account,roster)
    for _,d in ipairs(roster) do
      local match=nil
      for i,entry in ipairs(index) do
        if entry.accountId==account and entry.deviceId==d.deviceId then
          if match then return false end
          match={key=KEYS[14+i],user=entry.matrixUser}
        end
      end
      if not match or not match.key then return false end
      local raw=redis.call("GET",match.key)
      if not raw then return false end
      local ok,bundle=pcall(cjson.decode,raw)
      if not ok or type(bundle)~="table" or type(bundle.device_keys)~="table" then return false end
      local keys=bundle.device_keys
      if keys.user_id~=match.user or keys.device_id~=d.deviceId or type(keys.keys)~="table" or
        keys.keys["ed25519:"..d.deviceId]~=d.ed25519 or keys.keys["curve25519:"..d.deviceId]~=d.curve25519 then return false end
    end
    return true
  end
  return published(current.proposedBy,current.proposerRoster) and published(current.proposedTo,current.peerRoster)
end
-- Final key is the upload-token watermark, after explicit bundle keys.
-- A missing marker only means no tracked issuance; never proof of quiescence.
local function uploadWindowClear()
  local index=cjson.decode(ARGV[13])
  if #KEYS~=15+#index then return false end
  -- Issuance evidence is durable; token expiry cannot establish quiescence.
  if redis.call("EXISTS",KEYS[#KEYS]..":issued")==1 then return false end
  local raw=redis.call("GET",KEYS[#KEYS])
  if not raw then return true end
  if not string.match(raw,"^%d+$") then return false end
  local deadline=tonumber(raw)
  if not deadline or deadline>9007199254740991 then return false end
  return deadline<=now
end
-- Check evidence again at read time; the application verifies signatures
-- before EVAL, and this transaction binds them to the current consent/roster.
local function batchCurrent(batch,sender,receivers,receiverVersion,expectedSession,expectedRoom)
  if type(batch)~="table" or #batch~=#receivers then return false end
  if #batch==0 then return #receivers==0 and expectedSession~=nil end
  local seen={}
  local session=expectedSession or batch[1].sessionId
  for _,c in ipairs(batch) do
    if c.readinessEpoch~=current.readinessEpoch or c.generation~=generation or c.roomId~=(expectedRoom or ARGV[16]) or c.sessionId~=session or c.senderDeviceId~=sender.deviceId or
       c.sender.deviceId~=sender.deviceId or c.sender.ed25519~=sender.ed25519 or c.sender.curve25519~=sender.curve25519 or
       c.recipientAuthVersion~=receiverVersion or c.expiresAt<=now or c.expiresAt>now+660000 or c.signedAt>=c.expiresAt or
       c.signedAt>now+60000 or c.signedAt<c.expiresAt-660000 or c.signedAt<current.acceptedAt or seen[c.recipientDeviceId] then return false end
    local matched=false
    for _,d in ipairs(receivers) do
      if c.recipientDeviceId==d.deviceId and c.recipient.deviceId==d.deviceId and c.recipient.ed25519==d.ed25519 and c.recipient.curve25519==d.curve25519 then matched=true end
    end
    if not matched then return false end
    seen[c.recipientDeviceId]=true
  end
  return true
end
local function siblingsOf(roster,sender)
  local siblings={}
  for _,d in ipairs(roster) do if d.deviceId~=sender.deviceId then table.insert(siblings,d) end end
  return siblings
end
local function allAttested(direct)
  if not current or current.state~="agreed" then return false end
  local attestations=direct and current.directAttestations or current.attestations
  local siblingAttestations=direct and current.directSiblingAttestations or current.siblingAttestations
  local expectedRoom=ARGV[16]
  if direct then
    -- Avoid Lua's and/or fallback to experimental evidence when a direct
    -- batch is absent. Only the server-verified direct room is eligible.
    if type(current.directAttestations)~="table" or type(current.directAttestedRoom)~="string" or #generation~=64 or not current.directPreparationId then return false end
    attestations=current.directAttestations
    siblingAttestations=current.directSiblingAttestations
    expectedRoom=current.directAttestedRoom
  end
  if type(attestations)~="table" then return false end
  local function side(account,senders,receivers,receiverVersion,senderVersion)
    local rows=attestations[account]
    local siblingRows=(siblingAttestations or {})[account] or {}
    if type(rows)~="table" then return false end
    for _,d in ipairs(senders) do
      local batch=rows[d.deviceId]
      if not batchCurrent(batch,d,receivers,receiverVersion,nil,expectedRoom) then return false end
      if not batchCurrent(siblingRows[d.deviceId] or {},d,siblingsOf(senders,d),senderVersion,batch[1].sessionId,expectedRoom) then return false end
    end
    return true
  end
  return side(current.proposedBy,current.proposerRoster,current.peerRoster,current.peerVersion,current.proposerVersion) and side(current.proposedTo,current.peerRoster,current.proposerRoster,current.proposerVersion,current.peerVersion)
end
-- A candidate is stable across readiness rotations, but not across a new
-- agreement. Legacy friendships without a generation cannot prepare a room.
if current and current.state=="agreed" and #generation==64 and (type(current.directPreparationId)~="string" or #current.directPreparationId~=32) then
  current.directPreparationId=ARGV[17]
  saveCurrent()
end
local function readinessSnapshot()
  return {mutualConsent=current~=nil and current.state=="agreed",signedSessionReadiness=allAttested(),publishedDeviceKeys=allPublished(),
      legacyHistoryEmpty=redis.call("ZCARD",KEYS[11])==0 and redis.call("ZCARD",KEYS[12])==0,
      legacyOutboxEmpty=redis.call("ZCARD",KEYS[13])==0 and redis.call("ZCARD",KEYS[14])==0,legacyUploadWindowClear=uploadWindowClear()}
end
local function eligible(readiness)
  if redis.call("EXISTS",KEYS[9])==1 then return false end
  local sessionReady=readiness.signedSessionReadiness
  if #generation==64 then sessionReady=allAttested(true) end
  return readiness.mutualConsent and sessionReady and readiness.publishedDeviceKeys and readiness.legacyHistoryEmpty and readiness.legacyOutboxEmpty and readiness.legacyUploadWindowClear
end
local function approvalCurrent(role)
  local entry=(current.activationApprovals or {})[role]
  return type(entry)=="table" and entry.revision==current.activationRevision and
    type(entry.expiresAt)=="number" and entry.expiresAt>now and entry.expiresAt<=now+120000
end
local function pilotApprovalCurrent(role)
  local entry=(current.pilotApprovals or {})[role]
  return type(entry)=="table" and entry.revision==current.activationRevision and
    entry.environment==ARGV[22] and entry.candidate==current.directPreparationId and type(entry.expiresAt)=="number" and entry.expiresAt>now and entry.expiresAt<=now+120000
end
local function pilotEligible(readiness)
  return (stagingPilot or productionDirect) and #generation==64 and current~=nil and current.directPreparationId~=nil and
    eligible(readiness) and allAttested(true) and approvalCurrent("proposer") and approvalCurrent("acceptor")
end
local function view()
  local readiness=readinessSnapshot()
  local result={state="none",generation=generation,activationAllowed=false,encryptionActive=false,plaintextBlocked=redis.call("EXISTS",KEYS[9])==1,readiness=readiness}
  if current then
    result.state=current.state
    result.offerId=current.offerId
    result.expiresAt=current.expiresAt
    result.proposedByMe=current.proposedBy==actor
    if current.state=="agreed" then
      result.readinessEpoch=current.readinessEpoch
      if #generation==64 then
        result.directPreparationId=current.directPreparationId
        result.directSessionReadiness=allAttested(true)
      end
      local ready=eligible(readiness)
      -- A blocker observed by any signed operation invalidates approvals.
      -- Never turn a passing snapshot into a durable authorization.
      if not ready and current.activationApprovals then resetPreparation();saveCurrent() end
      local mine=current.proposedBy==actor and "proposer" or "acceptor"
      local theirs=mine=="proposer" and "acceptor" or "proposer"
      local myApproval=ready and approvalCurrent(mine) or false
      local peerApproval=ready and approvalCurrent(theirs) or false
      result.activationPreparation={revision=current.activationRevision,eligible=ready,approvedByMe=myApproval,approvedByPeer=peerApproval,bothApproved=myApproval and peerApproval}
      if stagingPilot or productionDirect then
        local permitted=pilotEligible(readiness)
        if not permitted and current.pilotApprovals then current.pilotApprovals=nil;saveCurrent() end
        result.pilotCutover={production=productionDirect or nil,eligible=permitted,approvedByMe=permitted and pilotApprovalCurrent(mine) or false,approvedByPeer=permitted and pilotApprovalCurrent(theirs) or false,committed=false}
      end
    end
  end
  return {1,cjson.encode(result)}
end
if action=="initialize-friendship" then
  -- Restore the usual bundle and upload key layout for readiness checks.
  table.remove(KEYS)
  local result=view()
  if not redis.call("SET",KEYS[10],generation,"NX") then return {-2,"{}"} end
  return result
end
if action=="status" or action=="readiness-context" then return view() end
if action=="invalidate" then
  -- Any current device on either side may revoke preparation evidence.
  -- This must remain possible even when consent submission is disabled.
  if current and current.state=="agreed" then resetReadiness() end
  return view()
end
if action=="cancel" then
  if not current or current.offerId~=offer then return {-2,"{}"} end
  redis.call("DEL",KEYS[8])
  current=nil
  return view()
end
if redis.call("EXISTS",KEYS[9])==1 then return {-4,"{}"} end
if action=="commit-staging-pilot" or action=="commit-production-direct" then
  if not current or current.state~="agreed" or current.offerId~=offer or current.activationRevision~=(ARGV[19] or "") or current.directPreparationId~=(ARGV[20] or "") then return {-2,"{}"} end
  if not pilotEligible(readinessSnapshot()) then
    resetPreparation()
    saveCurrent()
    return {-5,"{}"}
  end
  if not ARGV[21] or ARGV[21]=="" or current.directAttestedRoom~=ARGV[21] then return {-3,"{}"} end
  local role=current.proposedBy==actor and "proposer" or "acceptor"
  current.pilotApprovals=current.pilotApprovals or {}
  if not pilotApprovalCurrent(role) then
    current.pilotApprovals[role]={environment=ARGV[22],revision=current.activationRevision,candidate=current.directPreparationId,deviceId=ARGV[4],expiresAt=math.min(now+120000,tonumber(current.expiresAt),current.activationApprovals[role].expiresAt)}
  end
  if not pilotApprovalCurrent("proposer") or not pilotApprovalCurrent("acceptor") then
    saveCurrent()
    return view()
  end
  -- Recheck all predicates inside the same transaction as the permanent write.
  -- No legacy rows are deleted and no existing reservation is overwritten.
  if not pilotEligible(readinessSnapshot()) then return {-5,"{}"} end
  local participants={actor,peer}
  table.sort(participants)
  local policy="chatplus-e2ee-direct-v2:"..cjson.encode({version=1,mode="encrypted-direct",participants=participants,generation=generation,
    activationId=current.directPreparationId,roomId=ARGV[21],activatedAt=now})
  if not redis.call("SET",KEYS[9],policy,"NX") then return {-4,"{}"} end
  -- The latch is the authoritative result, including if the HTTP reply is lost.
  -- Keep the response compatible with the existing reserved pilot status.
  return {1,cjson.encode({state="agreed",generation=generation,activationAllowed=false,encryptionActive=false,plaintextBlocked=true,readiness=readinessSnapshot(),
    offerId=current.offerId,expiresAt=current.expiresAt,proposedByMe=current.proposedBy==actor,readinessEpoch=current.readinessEpoch,
    directPreparationId=current.directPreparationId,directSessionReadiness=true,pilotCutover={production=productionDirect or nil,eligible=false,approvedByMe=true,approvedByPeer=true,committed=true}})}
end
if action=="approve-preparation" then
  if not current or current.state~="agreed" or current.offerId~=offer or current.activationRevision~=(ARGV[19] or "") then return {-2,"{}"} end
  if not eligible(readinessSnapshot()) then
    resetPreparation()
    saveCurrent()
    return {-5,"{}"}
  end
  local role=current.proposedBy==actor and "proposer" or "acceptor"
  current.activationApprovals=current.activationApprovals or {}
  -- Expiry is server time; retries do not renew a still-current approval.
  if not approvalCurrent(role) then
    current.activationApprovals[role]={revision=current.activationRevision,deviceId=ARGV[4],expiresAt=math.min(now+120000,tonumber(current.expiresAt))}
    saveCurrent()
  end
  return view()
end
if action=="attest" then
  if not current or current.state~="agreed" or current.offerId~=offer then return {-2,"{}"} end
  local own=current.proposedBy==actor and current.proposerRoster or current.peerRoster
  local others=current.proposedBy==actor and current.peerRoster or current.proposerRoster
  local sender=nil
  for _,d in ipairs(own) do if d.deviceId==ARGV[4] then sender=d end end
  local directId=ARGV[20] or ""
  local direct=directId~=""
  local expectedRoom=ARGV[16]
  if direct then
    if #generation~=64 or current.directPreparationId~=directId or not ARGV[21] or ARGV[21]=="" or
       (current.directAttestedRoom and current.directAttestedRoom~=ARGV[21]) then return {-2,"{}"} end
    expectedRoom=ARGV[21]
  end
  local batch=cjson.decode(ARGV[15])
  if not sender or not batchCurrent(batch,sender,others,peerVersion,nil,expectedRoom) then return {-3,"{}"} end
  local siblingBatch=cjson.decode(ARGV[18] or "[]")
  if not batchCurrent(siblingBatch,sender,siblingsOf(own,sender),version,batch[1].sessionId,expectedRoom) then return {-3,"{}"} end
  local field=direct and "directAttestations" or "attestations"
  local siblingField=direct and "directSiblingAttestations" or "siblingAttestations"
  current[field]=current[field] or {}
  current[field][actor]=current[field][actor] or {}
  current[field][actor][sender.deviceId]=batch
  current[siblingField]=current[siblingField] or {}
  current[siblingField][actor]=current[siblingField][actor] or {}
  current[siblingField][actor][sender.deviceId]=siblingBatch
  if direct then current.directAttestedRoom=expectedRoom end
  -- Every new submission changes the exact evidence snapshot.
  resetPreparation()
  redis.call("SET",KEYS[8],cjson.encode(current),"PX",math.max(1,tonumber(current.expiresAt)-now))
  return view()
end
local ownRoster=cjson.decode(ARGV[10])
local peerRoster=cjson.decode(ARGV[11])
if not rosterMatches(KEYS[3],ownRoster) or not rosterMatches(KEYS[4],peerRoster) then return {-3,"{}"} end
if action=="propose" then
  if current then
    if current.offerId==offer and current.proposedBy==actor then return view() end
    return {-2,"{}"}
  end
  current={state="offered",protocolVersion=2,friendshipGeneration=generation,offerId=offer,proposedBy=actor,proposedTo=peer,proposerVersion=version,peerVersion=peerVersion,
    proposerRoster=ownRoster,peerRoster=peerRoster,proposedAt=now,expiresAt=now+tonumber(ARGV[12]),proposerDevice=ARGV[4]}
  redis.call("SET",KEYS[8],cjson.encode(current),"PX",tonumber(ARGV[12]))
  return view()
end
if not current or current.offerId~=offer or current.proposedTo~=actor or current.proposedBy~=peer then return {-2,"{}"} end
if current.state=="agreed" then return view() end
if current.state~="offered" then return {-2,"{}"} end
current.state="agreed"
current.acceptedAt=now
current.readinessEpoch=ARGV[17]
resetPreparation()
if #generation==64 then current.directPreparationId=ARGV[17] end
current.acceptorDevice=ARGV[4]
redis.call("SET",KEYS[8],cjson.encode(current),"PX",math.max(1,tonumber(current.expiresAt)-now))
return view()
`

export async function processConsent(origin:string,actor:string,version:number,request:ConsentRequest){
  const ownDevices=await listRegisteredDevices(actor)
  const own=ownDevices.find(d=>d.deviceId===request.deviceId)
  if(!own||!verifyConsent(origin,actor,version,request,own))return {status:0,body:{}}
  const peer=request.peerAccountId
  const stagingPilot=stagingCutoverAllowed(origin,actor,peer)
  if(request.action==="commit-staging-pilot"&&!stagingPilot)return {status:0,body:{}}
  const productionDirect=productionCutoverAllowed(origin,actor,peer)
  if(request.action==="commit-production-direct"&&!productionDirect)return {status:0,body:{}}
  const peerDevices=await listRegisteredDevices(peer)
  if(request.action==="attest"&&!verifyReadinessConfirmations(origin,actor,request,own,peerDevices,Date.now(),ownDevices))return {status:0,body:{}}
  const bundles=[...ownDevices.filter(d=>d.revokedAt===null).map(d=>({accountId:actor,deviceId:d.deviceId,matrixUser:matrixUserForAccount(origin,actor)})),...peerDevices.filter(d=>d.revokedAt===null).map(d=>({accountId:peer,deviceId:d.deviceId,matrixUser:matrixUserForAccount(origin,peer)}))]
  const canonical=[actor,peer].sort().join("--")
  const reverse=[actor,peer].sort().reverse().join("--")
  const keys=["user:"+actor,"user:"+peer,registry(actor),registry(peer),"user:"+actor+":friends","user:"+peer+":friends",
    "e2ee:consent-nonce:"+digest(JSON.stringify([actor,own.deviceId,request.nonce])),
    "e2ee:conversation-consent:"+digest(JSON.stringify([origin,...[actor,peer].sort()])),conversationPolicyKey([actor,peer].sort().join("--")),friendshipGenerationKey(actor,peer),
    `chat:${canonical}:messages`,`chat:${reverse}:messages`,`chat:${canonical}:delivery:outbox`,`chat:${reverse}:delivery:outbox`,
    ...bundles.map(d=>"e2ee:initial-keys:"+digest(JSON.stringify([d.accountId,d.deviceId]))),legacyUploadWatermarkKey(canonical)]
  if(request.action==="initialize-friendship")keys.push("e2ee:experimental-messages:"+digest(JSON.stringify([origin,...[actor,peer].sort()])))
  const [status,raw]=await db.eval(consentAtomic,keys,[actor,peer,String(version),own.deviceId,own.ed25519,own.curve25519,request.action,String(request.timestamp),
    "offerId" in request?request.offerId:"","ownRoster" in request?JSON.stringify(request.ownRoster):"[]",
    "peerRoster" in request?JSON.stringify(request.peerRoster):"[]",String(CONSENT_TTL_MS),JSON.stringify(bundles),request.generation,request.action==="attest"?JSON.stringify(request.confirmations):"[]",experimentalRoomFor(origin,actor,peer,request.generation),randomBytes(16).toString("hex"),request.action==="attest"?JSON.stringify(request.siblingConfirmations||[]):"[]",request.action==="approve-preparation"||request.action==="commit-staging-pilot"||request.action==="commit-production-direct"?request.activationRevision:"",(request.action==="attest"||request.action==="commit-staging-pilot"||request.action==="commit-production-direct")?request.directPreparationId||"":"",(request.action==="attest"||request.action==="commit-staging-pilot"||request.action==="commit-production-direct")&&request.directPreparationId?directRoomFor(origin,actor,peer,request.generation,request.directPreparationId):"",stagingPilot?"staging-only":productionDirect?"production-direct":"",request.action==="initialize-friendship"?randomBytes(32).toString("hex"):""]) as [number|string,unknown]
  if(Number(status)!==1)return {status:Number(status),body:{}}
  return {status:1,body:consentStatusSchema.parse(typeof raw==="string"?JSON.parse(raw):raw)}
}
