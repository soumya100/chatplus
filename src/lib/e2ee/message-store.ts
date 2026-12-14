import { createHash } from "node:crypto"
import { db } from "../db"
import { listRegisteredDevices } from "./device-store"
import { experimentalMessageIdentity, EXPERIMENTAL_MESSAGE_RETENTION_MS, type ExperimentalMessageRequest } from "./message-contract"
import { experimentalRoomFor, verifyExperimentalMessage } from "./message-policy"
import { friendshipGenerationKey } from "./friendship-generation"
import {conversationPolicyKey} from "./conversation-policy"
import {directMessageIdentity,type DirectMessageRequest,type DirectSend} from "./direct-message-contract"
import {decodeDirectPolicy,verifyDirectMessage} from "./direct-message-policy"
import { experimentalGenerationSchema } from "./message-contract"
import { getDirectChatAuthorization } from "../chat-access"

const digest=(value:string)=>createHash("sha256").update(value).digest("hex")
const registry=(id:string)=>"e2ee:devices:"+digest(id)

// Separate bounded experimental history. All authorization, recipient roster
// checks, sequence allocation and idempotency happen atomically. Never insert
// into the legacy chat history, unread counters, Pusher, search or notifications.
const experimentalMessageAtomic = `
-- chatplus-e2ee-experimental-message-v1
local aRaw=redis.call("GET",KEYS[1])
local bRaw=redis.call("GET",KEYS[2])
if not aRaw or not bRaw then return {0,"{}"} end
local a=cjson.decode(aRaw)
local b=cjson.decode(bRaw)
if a.id~=ARGV[1] or b.id~=ARGV[2] or ARGV[1]==ARGV[2] or
   (a.suspendedAt and a.suspendedAt~=cjson.null) or (b.suspendedAt and b.suspendedAt~=cjson.null) or
   tonumber((a.auth or {}).sessionVersion or 0)~=tonumber(ARGV[3]) then return {0,"{}"} end
if redis.call("SISMEMBER",KEYS[5],ARGV[2])~=1 or redis.call("SISMEMBER",KEYS[6],ARGV[1])~=1 then return {0,"{}"} end
-- The experimental transport cannot serve a reserved real conversation.
-- The direct pilot requires the exact previously validated persistent policy.
-- No policy mutation or implicit fallback is allowed in this transaction.
if #KEYS~=11 then return {0,"{}"} end
local mode=ARGV[14] or "experimental"
local activationId=""
local activatedAt=0
if mode=="experimental" then
  if redis.call("EXISTS",KEYS[11])==1 then return {0,"{}"} end
elseif mode=="direct" then
  local rawPolicy=redis.call("GET",KEYS[11])
  if not rawPolicy or rawPolicy~=ARGV[15] or redis.call("TTL",KEYS[11])~=-1 then return {0,"{}"} end
  local prefix="chatplus-e2ee-direct-v1:"
  if string.sub(rawPolicy,1,#prefix)~=prefix then return {0,"{}"} end
  local ok,p=pcall(cjson.decode,string.sub(rawPolicy,#prefix+1))
  if not ok or type(p)~="table" or p.version~=1 or p.mode~="encrypted-direct" or type(p.participants)~="table" or
     #p.participants~=2 or p.generation~=ARGV[13] or p.roomId~=ARGV[9] or p.activationId~=ARGV[16] or
     not ((p.participants[1]==ARGV[1] and p.participants[2]==ARGV[2]) or (p.participants[2]==ARGV[1] and p.participants[1]==ARGV[2])) or
     type(p.activatedAt)~="number" then return {0,"{}"} end
  activationId=p.activationId
  activatedAt=p.activatedAt
else return {0,"{}"} end
-- The signed room was derived from this exact friendship generation.
if (redis.call("GET",KEYS[10]) or "")~=ARGV[13] then return {0,"{}"} end
local raw=redis.call("HGET",KEYS[3],ARGV[4])
if not raw then return {0,"{}"} end
local own=cjson.decode(raw)
if own.deviceId~=ARGV[4] or own.ed25519~=ARGV[5] or own.curve25519~=ARGV[6] or
   (own.revokedAt and own.revokedAt~=cjson.null) then return {0,"{}"} end
local action=ARGV[7]
if action~="send" and action~="history" then return {0,"{}"} end
-- Revalidate the signed request against the authoritative Redis clock before
-- consuming a nonce, pruning history or committing a ciphertext event.
local clock=redis.call("TIME")
local now=tonumber(clock[1])*1000+math.floor(tonumber(clock[2])/1000)
local signedAt=tonumber(ARGV[8])
if activatedAt>now then return {0,"{}"} end
if not signedAt or signedAt~=math.floor(signedAt) or math.abs(now-signedAt)>60000 then return {0,"{}"} end
local room=ARGV[9]
local record=nil
if action=="send" then
  record=cjson.decode(ARGV[11])
  local created=tonumber(record.createdAt)
  local expires=tonumber(record.expiresAt)
  if not created or created~=math.floor(created) or created<=0 or created>now or created<activatedAt or
     (record.activationId or "")~=activationId or
     not expires or expires~=created+604800000 or expires<=now or
     type(record.proof)~="table" or record.proof.timestamp~=signedAt or
     record.roomId~=room or record.senderAccountId~=ARGV[1] or record.peerAccountId~=ARGV[2] or record.senderDeviceId~=ARGV[4] or
     record.content.device_id~=ARGV[4] or record.content.sender_key~=ARGV[6] then return {0,"{}"} end
  record.queuedAt=now
end
if not redis.call("SET",KEYS[7],"1","EX",180,"NX") then return {-1,"{}"} end
local count=0
local visible={}
local items=redis.call("HGETALL",KEYS[8])
for i=1,#items,2 do
  local item=cjson.decode(items[i+1])
  if tonumber(item.expiresAt)<=now then redis.call("HDEL",KEYS[8],items[i])
  else
    count=count+1
    if action=="history" and item.roomId==room and (item.activationId or "")==activationId and tonumber(item.createdAt)>=activatedAt and tonumber(item.sequence)>tonumber(ARGV[12]) then
      local permitted=item.senderAccountId==ARGV[1] and item.peerAccountId==ARGV[2] and item.senderDeviceId==ARGV[4] and item.content.sender_key==ARGV[6]
      local audience=nil
      if item.senderAccountId==ARGV[2] and item.peerAccountId==ARGV[1] then audience=item.recipients
      elseif item.senderAccountId==ARGV[1] and item.peerAccountId==ARGV[2] and item.senderDeviceId~=ARGV[4] then audience=item.ownRecipients end
      if audience then
        for _,recipient in ipairs(audience) do
          if recipient.deviceId==ARGV[4] and recipient.ed25519==ARGV[5] and recipient.curve25519==ARGV[6] then permitted=true end
        end
      end
      if permitted then table.insert(visible,item) end
    end
  end
end
if action=="history" then
  table.sort(visible,function(x,y) return x.sequence<y.sequence end)
  local page={}
  local nextAfter=tonumber(ARGV[12])
  for i=1,math.min(20,#visible) do page[i]=visible[i];nextAfter=visible[i].sequence end
  return {1,cjson.encode({events=page,nextAfter=nextAfter,hasMore=#visible>20})}
end
-- The send record was validated before any replay or history mutation.
-- Require all current active recipient identities, including active devices
-- that have not published keys yet. No partial fanout or admin exception.
local roster={}
for _,recipient in ipairs(record.recipients) do
  if roster[recipient.deviceId] then return {0,"{}"} end
  roster[recipient.deviceId]=recipient
end
local actual=0
local devices=redis.call("HGETALL",KEYS[4])
for i=1,#devices,2 do
  local id=devices[i]
  local target=cjson.decode(devices[i+1])
  if not target.revokedAt or target.revokedAt==cjson.null then
    actual=actual+1
    local expected=roster[id]
    if target.deviceId~=id or not expected or expected.ed25519~=target.ed25519 or expected.curve25519~=target.curve25519 then return {-3,"{}"} end
  end
end
if actual==0 or actual~=#record.recipients then return {-3,"{}"} end
-- Sender's other active devices must be covered too, even when an old
-- client omits ownRecipients. A legacy send can only cover a single-device
-- account. Historical rows are never retroactively expanded.
local siblings=record.ownRecipients or {}
local ownRoster={}
for _,recipient in ipairs(siblings) do
  if recipient.deviceId==ARGV[4] or ownRoster[recipient.deviceId] then return {-3,"{}"} end
  ownRoster[recipient.deviceId]=recipient
end
local ownCount=0
local ownDevices=redis.call("HGETALL",KEYS[3])
for i=1,#ownDevices,2 do
  local id=ownDevices[i]
  local d=cjson.decode(ownDevices[i+1])
  if id~=ARGV[4] and (not d.revokedAt or d.revokedAt==cjson.null) then
    ownCount=ownCount+1
    local expected=ownRoster[id]
    if d.deviceId~=id or not expected or expected.ed25519~=d.ed25519 or expected.curve25519~=d.curve25519 then return {-3,"{}"} end
  end
end
if ownCount~=#siblings then return {-3,"{}"} end
local existing=redis.call("HGET",KEYS[8],ARGV[10])
if existing then
  local old=cjson.decode(existing)
  if old.fingerprint~=record.fingerprint then return {-2,"{}"} end
  return {1,cjson.encode({eventId=old.eventId,sequence=old.sequence,duplicate=true})}
end
if count>=64 then return {-4,"{}"} end
record.sequence=redis.call("INCR",KEYS[9])
redis.call("HSET",KEYS[8],ARGV[10],cjson.encode(record))
redis.call("EXPIRE",KEYS[8],691200)
redis.call("EXPIRE",KEYS[9],691200)
return {1,cjson.encode({eventId=record.eventId,sequence=record.sequence,duplicate=false})}
`

export async function getExperimentalRoomContext(origin:string,actor:string,peer:string) {
  const authorization=await getDirectChatAuthorization(db,[actor,peer].sort().join("--"),actor)
  if(!authorization||authorization.peer!==peer)return null
  const generation=experimentalGenerationSchema.parse(authorization.generation)
  return {peerAccountId:peer,generation,roomId:experimentalRoomFor(origin,actor,peer,generation)}
}

export async function processExperimentalMessage(actor:string,version:number,origin:string,request:ExperimentalMessageRequest) {
  return processCiphertext(actor,version,origin,request,"experimental")
}

export async function getDirectEncryptedRoomContext(origin:string,actor:string,peer:string){
  const chatId=[actor,peer].sort().join("--")
  const authorization=await getDirectChatAuthorization(db,chatId,actor)
  if(!authorization||authorization.peer!==peer)return null
  const key=conversationPolicyKey(chatId)
  const [raw,ttl]=await Promise.all([db.get(key),db.ttl(key)])
  const policy=decodeDirectPolicy(raw,origin,actor,peer,authorization.generation)
  return policy&&ttl===-1?{peerAccountId:peer,generation:policy.generation,roomId:policy.roomId,activationId:policy.activationId,activatedAt:policy.activatedAt}:null
}

export async function processDirectEncryptedMessage(actor:string,version:number,origin:string,request:DirectMessageRequest){
  return processCiphertext(actor,version,origin,request,"direct")
}

async function processCiphertext(actor:string,version:number,origin:string,request:ExperimentalMessageRequest|DirectMessageRequest,mode:"experimental"|"direct"){
  const peer=request.peerAccountId
  const generationKey=friendshipGenerationKey(actor,peer)
  const policyKey=conversationPolicyKey([actor,peer].sort().join("--"))
  const [devices,storedGeneration,rawPolicy]=await Promise.all([listRegisteredDevices(actor),db.get(generationKey),mode==="direct"?db.get(policyKey):Promise.resolve(null)])
  const generation=experimentalGenerationSchema.safeParse(storedGeneration??"")
  const own=devices.find(d=>d.deviceId===request.deviceId)
  if(!generation.success||!own)return {status:0,body:{}}
  const policy=mode==="direct"?decodeDirectPolicy(rawPolicy,origin,actor,peer,generation.data):null
  if(mode==="direct"){
    if(!policy||!("activationId" in request)||!verifyDirectMessage(origin,actor,version,request,own,policy))return {status:0,body:{}}
  }else if("activationId" in request||!verifyExperimentalMessage(origin,actor,version,request,own,Date.now(),generation.data))return {status:0,body:{}}
  const roomDigest=policy?digest(JSON.stringify(["direct",origin,policy.roomId,policy.activationId])):digest(JSON.stringify(generation.data?[origin,...[actor,peer].sort(),generation.data]:[origin,...[actor,peer].sort()]))
  const namespace=policy?"e2ee:direct":"e2ee:experimental"
  const activationId=policy?.activationId||""
  const record=request.action==="send"?{
    eventId:request.eventId,roomId:request.roomId,senderAccountId:actor,peerAccountId:peer,senderDeviceId:own.deviceId,...(policy?{activationId}:{}),
    content:request.content,recipients:request.recipients,...(request.ownRecipients===undefined?{}:{ownRecipients:request.ownRecipients}),createdAt:request.createdAt,
    expiresAt:request.createdAt+EXPERIMENTAL_MESSAGE_RETENTION_MS,
    fingerprint:digest(policy?directMessageIdentity(origin,actor,request as DirectSend):experimentalMessageIdentity(origin,actor,request)),
    proof:{authVersion:version,timestamp:request.timestamp,nonce:request.nonce,signature:request.signature},
  }:{}
  const eventKey=request.action==="send"?digest(JSON.stringify([actor,own.deviceId,request.eventId])):""
  const keys=["user:"+actor,"user:"+peer,registry(actor),registry(peer),"user:"+actor+":friends","user:"+peer+":friends",
    namespace+"-message-nonce:"+digest(JSON.stringify([actor,own.deviceId,request.nonce])),
    policy?"e2ee:direct-messages:"+roomDigest:"e2ee:experimental-messages:"+roomDigest,namespace+"-message-sequence:"+roomDigest,generationKey,policyKey]
  const [status,raw]=await db.eval(experimentalMessageAtomic,keys,[actor,peer,String(version),own.deviceId,own.ed25519,own.curve25519,
    request.action,String(request.timestamp),request.roomId,eventKey,JSON.stringify(record),String(request.action==="history"?request.after:0),generation.data,mode,typeof rawPolicy==="string"?rawPolicy:"",activationId]) as [number|string,unknown]
  const body=typeof raw==="string"?JSON.parse(raw):raw
  if(Number(status)===1 && request.action==="history"){
    const page=body as {events?:unknown;nextAfter?:number;hasMore?:boolean}
    if(page.events && !Array.isArray(page.events) && Object.keys(page.events).length===0) page.events=[]
    if(!Array.isArray(page.events)||!Number.isSafeInteger(page.nextAfter)||typeof page.hasMore!=="boolean") throw new Error("Invalid experimental history response")
    // Redis cjson serializes a signed empty sibling array as {}. Restore
    // only that exact empty representation, never missing or nonempty data.
    for(const event of page.events){
      if(event&&typeof event==="object"&&event.ownRecipients&&typeof event.ownRecipients==="object"&&!Array.isArray(event.ownRecipients)&&Object.keys(event.ownRecipients).length===0)event.ownRecipients=[]
    }
  }
  return {status:Number(status),body}
}
