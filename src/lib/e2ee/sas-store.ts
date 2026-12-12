import {createHash} from "node:crypto"
import {db} from "../db"
import {listRegisteredDevices} from "./device-store"
import {friendshipGenerationKey} from "./friendship-generation"
import {sasEventIdentity,SAS_TTL_MS,type SasRequest} from "./sas-contract"
import {verifySasRequest} from "./sas-policy"

const digest=(s:string)=>createHash("sha256").update(s).digest("hex")
const registry=(id:string)=>"e2ee:devices:"+digest(id)

// One short-lived native SAS flow per exact device pair. No trust flags,
// encryption policy, message history or key material are modified here.
const sasAtomic = `
-- chatplus-e2ee-sas-transport-v1
local ar=redis.call("GET",KEYS[1])
local br=redis.call("GET",KEYS[2])
if not ar or not br then return {0,"{}"} end
local a=cjson.decode(ar)
local b=cjson.decode(br)
local actor=ARGV[1]
local peer=ARGV[2]
local version=tonumber(ARGV[3])
local peerVersion=tonumber((b.auth or {}).sessionVersion or 0)
if actor==peer or a.id~=actor or b.id~=peer or
  (a.suspendedAt and a.suspendedAt~=cjson.null) or (b.suspendedAt and b.suspendedAt~=cjson.null) or
  tonumber((a.auth or {}).sessionVersion or 0)~=version then return {0,"{}"} end
if redis.call("SISMEMBER",KEYS[5],peer)~=1 or redis.call("SISMEMBER",KEYS[6],actor)~=1 then return {0,"{}"} end
local function matches(key,id,ed,curve)
  local raw=redis.call("HGET",key,id)
  if not raw then return false end
  local d=cjson.decode(raw)
  return d.deviceId==id and d.ed25519==ed and d.curve25519==curve and (not d.revokedAt or d.revokedAt==cjson.null)
end
if not matches(KEYS[3],ARGV[4],ARGV[5],ARGV[6]) or not matches(KEYS[4],ARGV[7],ARGV[8],ARGV[9]) then return {0,"{}"} end
local action=ARGV[10]
if action~="send" and action~="pull" and action~="ack" then return {0,"{}"} end
-- Check the signed generation and authoritative clock before any mutation.
local generation=redis.call("GET",KEYS[9]) or ""
if generation~=ARGV[16] then return {0,"{}"} end
local clock=redis.call("TIME")
local now=tonumber(clock[1])*1000+math.floor(tonumber(clock[2])/1000)
local signedAt=tonumber(ARGV[11])
if not signedAt or signedAt~=math.floor(signedAt) or math.abs(now-signedAt)>60000 then return {0,"{}"} end
local flowId=ARGV[12]
local eventId=ARGV[13]
local record=nil
if action=="send" then
  record=cjson.decode(ARGV[14])
  if record.generation~=generation or type(record.proof)~="table" or record.proof.timestamp~=signedAt then return {0,"{}"} end
  if record.flowId~=flowId or record.eventId~=eventId or record.senderAccountId~=actor or record.senderDeviceId~=ARGV[4] or record.recipientAccountId~=peer or record.recipientDeviceId~=ARGV[7] or record.event.content.transaction_id~=flowId then return {0,"{}"} end
  if record.event.content.from_device and record.event.content.from_device~=ARGV[4] then return {0,"{}"} end
  record.queuedAt=now
end
if not redis.call("SET",KEYS[7],"1","EX",180,"NX") then return {-1,"{}"} end
local raw=redis.call("GET",KEYS[8])
local flow=raw and cjson.decode(raw) or nil
if flow then
  local forward=flow.initiator==actor
  if flow.generation~=generation or flow.expiresAt<=now or
    (forward and (flow.initiatorVersion~=version or flow.recipientVersion~=peerVersion or flow.initiatorDevice~=ARGV[4] or flow.recipientDevice~=ARGV[7] or flow.initiatorEd~=ARGV[5] or flow.recipientEd~=ARGV[8] or flow.initiatorCurve~=ARGV[6] or flow.recipientCurve~=ARGV[9])) or
    (not forward and (flow.initiator~=peer or flow.initiatorVersion~=peerVersion or flow.recipientVersion~=version or flow.initiatorDevice~=ARGV[7] or flow.recipientDevice~=ARGV[4] or flow.initiatorEd~=ARGV[8] or flow.recipientEd~=ARGV[5] or flow.initiatorCurve~=ARGV[9] or flow.recipientCurve~=ARGV[6])) then
    redis.call("DEL",KEYS[8])
    flow=nil
  end
end
local function save()
  redis.call("SET",KEYS[8],cjson.encode(flow),"PX",math.max(1,flow.expiresAt-now))
end
local function drained()
  if not flow or not flow.terminal then return false end
  for _,item in ipairs(flow.events) do
    if not item.acknowledged then return false end
  end
  return true
end
if action=="pull" then
  -- New controllers see an idle pair only when terminal delivery is drained.
  -- A live controller may still read its exact terminal flow until expiry.
  if not flow or (drained() and flowId=="") then return {1,cjson.encode({active=false,events={}})} end
  if flowId~="" and flowId~=flow.flowId then return {-3,"{}"} end
  local events={}
  for _,item in ipairs(flow.events) do
    if item.recipientAccountId==actor and item.recipientDeviceId==ARGV[4] and not item.acknowledged then table.insert(events,item.record) end
  end
  return {1,cjson.encode({active=true,flowId=flow.flowId,expiresAt=flow.expiresAt,events=events})}
end
if action=="ack" then
  if not flow or flow.flowId~=flowId then return {-3,"{}"} end
  for _,item in ipairs(flow.events) do
    if item.eventId==eventId and item.senderAccountId==peer and item.recipientAccountId==actor and item.recipientDeviceId==ARGV[4] then
      if item.superseded then return {-2,"{}"} end
      if not item.acknowledged then
        item.acknowledged=true
        item.record=nil
        save()
      end
      return {1,cjson.encode({state="acknowledged",flowId=flowId,eventId=eventId})}
    end
  end
  return {-3,"{}"}
end
if flow and flow.flowId~=flowId and drained() and record.event.type=="m.key.verification.request" then
  flow=nil
end
if not flow then
  if record.event.type~="m.key.verification.request" then return {-3,"{}"} end
  local started=tonumber(record.event.content.timestamp)
  if not started or started>now+60000 or started<now-60000 then return {-3,"{}"} end
  -- Pair-scoped flow ID tombstone survives invalidation, terminal replacement,
  -- and original expiry. An old signed request cannot recreate its flow.
  if not redis.call("SET",KEYS[10],"1","PX",tonumber(ARGV[15])*2,"NX") then return {-2,"{}"} end
  flow={flowId=flowId,generation=generation,expiresAt=math.min(started,now)+tonumber(ARGV[15]),initiator=actor,initiatorDevice=ARGV[4],recipientDevice=ARGV[7],initiatorVersion=version,recipientVersion=peerVersion,initiatorEd=ARGV[5],recipientEd=ARGV[8],initiatorCurve=ARGV[6],recipientCurve=ARGV[9],events={}}
end
if flow.flowId~=flowId then return {-2,"{}"} end
for _,item in ipairs(flow.events) do
  if item.eventId==eventId and item.senderAccountId==actor then
    if item.superseded or item.fingerprint~=record.fingerprint then return {-2,"{}"} end
    return {1,cjson.encode({state=item.acknowledged and "acknowledged" or "pending",flowId=flowId,eventId=eventId})}
  end
end
if flow.terminal then return {-2,"{}"} end
local kind=record.event.type
if #flow.events>=32 then return {-4,"{}"} end
-- Reserve the last slot for an explicit cancellation.
if #flow.events>=31 and kind~="m.key.verification.cancel" then return {-4,"{}"} end
if #flow.events>0 and kind=="m.key.verification.request" then return {-2,"{}"} end
if kind=="m.key.verification.cancel" then
  flow.terminal="cancelled"
  -- A cancellation supersedes undelivered handshake/MAC packets. Retain
  -- fingerprints for exact retry, but never deliver those payloads again.
  for _,item in ipairs(flow.events) do
    if not item.acknowledged then item.superseded=true end
    item.acknowledged=true
    item.record=nil
  end
elseif kind=="m.key.verification.done" then
  local ownMac=false
  local peerMac=false
  local peerDone=false
  for _,item in ipairs(flow.events) do
    if item.kind=="m.key.verification.mac" then
      if item.senderAccountId==actor then ownMac=true else peerMac=true end
    end
    if item.kind=="m.key.verification.done" then
      if item.senderAccountId==actor then return {-2,"{}"} else peerDone=true end
    end
  end
  if not ownMac or not peerMac then return {-2,"{}"} end
  if peerDone then flow.terminal="completed" end
end
table.insert(flow.events,{eventId=eventId,kind=kind,senderAccountId=actor,recipientAccountId=peer,recipientDeviceId=ARGV[7],fingerprint=record.fingerprint,acknowledged=false,record=record})
save()
return {1,cjson.encode({state="pending",flowId=flowId,eventId=eventId})}
`

export async function processSasRequest(origin:string,actor:string,version:number,request:SasRequest){
  const peerAccount=request.peerAccountId
  const [ownDevices,peerDevices]=await Promise.all([listRegisteredDevices(actor),listRegisteredDevices(peerAccount)])
  const own=ownDevices.find(d=>d.deviceId===request.deviceId)
  const peer=peerDevices.find(d=>d.deviceId===request.peerDeviceId)
  if(!own||!peer||!verifySasRequest(origin,actor,version,request,own,peer))return {status:0,body:{}}
  const pair=[ [actor,own.deviceId],[peerAccount,peer.deviceId] ].sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0)
  const record=request.action==="send"?{flowId:request.flowId,eventId:request.eventId,event:request.event,
    senderAccountId:actor,senderDeviceId:own.deviceId,recipientAccountId:peerAccount,recipientDeviceId:peer.deviceId,generation:request.generation,
    fingerprint:digest(sasEventIdentity(origin,actor,request)),proof:{authVersion:version,timestamp:request.timestamp,nonce:request.nonce,signature:request.signature}}:{}
  const keys=["user:"+actor,"user:"+peerAccount,registry(actor),registry(peerAccount),"user:"+actor+":friends","user:"+peerAccount+":friends",
    "e2ee:sas-nonce:"+digest(JSON.stringify([actor,own.deviceId,request.nonce])),
    "e2ee:sas-flow:"+digest(JSON.stringify([origin,pair])),friendshipGenerationKey(actor,peerAccount),
    "e2ee:sas-flow-used:"+digest(JSON.stringify([origin,pair,"flowId" in request?request.flowId:""]))]
  const [status,raw]=await db.eval(sasAtomic,keys,[actor,peerAccount,String(version),own.deviceId,own.ed25519,own.curve25519,peer.deviceId,peer.ed25519,peer.curve25519,request.action,String(request.timestamp),
    "flowId" in request?request.flowId:"","eventId" in request?request.eventId:"",JSON.stringify(record),String(SAS_TTL_MS),request.generation]) as [number|string,unknown]
  const body=typeof raw==="string"?JSON.parse(raw):raw
  if(Number(status)===1&&request.action==="pull"){
    if(!body||typeof body!=="object")throw Error("Invalid SAS queue response.")
    if(body.events&&!Array.isArray(body.events)&&Object.keys(body.events).length===0)body.events=[]
    if(!Array.isArray(body.events)||typeof body.active!=="boolean")throw Error("Invalid SAS queue response.")
  }
  return {status:Number(status),body}
}
