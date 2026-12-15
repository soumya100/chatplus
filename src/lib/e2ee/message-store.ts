import { createHash } from "node:crypto"
import { db } from "../db"
import { listRegisteredDevices } from "./device-store"
import { experimentalMessageIdentity, EXPERIMENTAL_MESSAGE_RETENTION_MS, type ExperimentalMessageRequest } from "./message-contract"
import { experimentalRoomFor, verifyExperimentalMessage } from "./message-policy"
import { friendshipGenerationKey } from "./friendship-generation"
import {conversationPolicyKey} from "./conversation-policy"
import {DIRECT_MESSAGE_RETENTION_MS,directMessageIdentity,type DirectMessageRequest,type DirectSend} from "./direct-message-contract"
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
local mode=ARGV[14] or "experimental"
if (mode=="experimental" and #KEYS~=11) or (mode=="direct" and #KEYS~=14) then return {0,"{}"} end
local activationId=""
local activatedAt=0
if mode=="experimental" then
  if redis.call("EXISTS",KEYS[11])==1 then return {0,"{}"} end
elseif mode=="direct" then
  local rawPolicy=redis.call("GET",KEYS[11])
  if not rawPolicy or rawPolicy~=ARGV[15] or redis.call("TTL",KEYS[11])~=-1 then return {0,"{}"} end
  local prefix="chatplus-e2ee-direct-v2:"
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
if action~="send" and action~="history" and not (mode=="direct" and action=="receipt") then return {0,"{}"} end
-- Revalidate the signed request against the authoritative Redis clock before
-- consuming a nonce, pruning history or committing a ciphertext event.
local clock=redis.call("TIME")
local now=tonumber(clock[1])*1000+math.floor(tonumber(clock[2])/1000)
local signedAt=tonumber(ARGV[8])
if activatedAt>now then return {0,"{}"} end
if not signedAt or signedAt~=math.floor(signedAt) or math.abs(now-signedAt)>60000 then return {0,"{}"} end
local room=ARGV[9]
local retention=mode=="direct" and 2592000000 or 604800000
local after=tonumber(ARGV[12])
if not after or after<0 or after~=math.floor(after) or after>1000000000000 then return {0,"{}"} end
local record=nil
if action=="send" then
  record=cjson.decode(ARGV[11])
  local created=tonumber(record.createdAt)
  local expires=tonumber(record.expiresAt)
  if not created or created~=math.floor(created) or created<=0 or created>now or created<activatedAt or
     (record.activationId or "")~=activationId or
     not expires or expires~=created+retention or expires<=now or created<=now-604800000 or
     type(record.proof)~="table" or record.proof.timestamp~=signedAt or
     record.roomId~=room or record.senderAccountId~=ARGV[1] or record.peerAccountId~=ARGV[2] or record.senderDeviceId~=ARGV[4] or
     record.content.device_id~=ARGV[4] or record.content.sender_key~=ARGV[6] then return {0,"{}"} end
  record.queuedAt=now
end
if not redis.call("SET",KEYS[7],"1","EX",180,"NX") then return {-1,"{}"} end
local count=0
local visible={}
-- Direct storage uses bounded sorted indexes. A marker distinguishes a
-- never-indexed pilot room from a damaged index; never silently rebuild a
-- large or partially indexed room. Preserve old seven-day row expiries.
local function directRow(item)
  if type(item)~="table" or item.roomId~=room or item.activationId~=activationId or
    type(item.sequence)~="number" or item.sequence<1 or item.sequence~=math.floor(item.sequence) or item.sequence>1000000000000 or
    type(item.createdAt)~="number" or item.createdAt<activatedAt or type(item.expiresAt)~="number" or
    (item.expiresAt~=item.createdAt+604800000 and item.expiresAt~=item.createdAt+2592000000) then return false end
  return true
end
local function refreshDirectExpiry()
  local last=redis.call("ZREVRANGE",KEYS[13],0,0,"WITHSCORES")
  if #last==2 then
    local deadline=tonumber(last[2])
    redis.call("PEXPIREAT",KEYS[8],deadline)
    redis.call("PEXPIREAT",KEYS[12],deadline)
    redis.call("PEXPIREAT",KEYS[13],deadline)
  end
end
local function permitted(item)
  local allowed=item.senderAccountId==ARGV[1] and item.peerAccountId==ARGV[2] and item.senderDeviceId==ARGV[4] and item.content.sender_key==ARGV[6]
  local audience=nil
  if item.senderAccountId==ARGV[2] and item.peerAccountId==ARGV[1] then audience=item.recipients
  elseif item.senderAccountId==ARGV[1] and item.peerAccountId==ARGV[2] and item.senderDeviceId~=ARGV[4] then audience=item.ownRecipients end
  if audience then
    for _,recipient in ipairs(audience) do
      if recipient.deviceId==ARGV[4] and recipient.ed25519==ARGV[5] and recipient.curve25519==ARGV[6] then allowed=true end
    end
  end
  return allowed
end
if mode=="direct" then
  local indexed=redis.call("GET",KEYS[14])
  local rows=redis.call("HLEN",KEYS[8])
  local seqCount=redis.call("ZCARD",KEYS[12])
  local expiryCount=redis.call("ZCARD",KEYS[13])
  local counter=tonumber(redis.call("GET",KEYS[9]) or "0")
  if not counter or counter<0 or counter~=math.floor(counter) or counter>1000000000000 then return {-6,"{}"} end
  if not indexed then
    if rows>64 or seqCount~=0 or expiryCount~=0 then return {-6,"{}"} end
    local legacy=redis.call("HGETALL",KEYS[8])
    local seen={}
    -- Validate the entire small legacy room before any index writes.
    for i=1,#legacy,2 do
      local item=cjson.decode(legacy[i+1])
      if not directRow(item) or seen[item.sequence] or item.sequence>counter then return {-6,"{}"} end
      seen[item.sequence]=true
    end
    for i=1,#legacy,2 do
      local item=cjson.decode(legacy[i+1])
      if item.expiresAt<=now then redis.call("HDEL",KEYS[8],legacy[i])
      else
        redis.call("ZADD",KEYS[12],item.sequence,legacy[i])
        redis.call("ZADD",KEYS[13],item.expiresAt,legacy[i])
      end
    end
    redis.call("SET",KEYS[14],"v1")
    if counter>0 then redis.call("PERSIST",KEYS[9]) end
    refreshDirectExpiry()
  elseif indexed~="v1" or rows~=seqCount or rows~=expiryCount or (rows>0 and counter==0) then return {-6,"{}"} end
  -- A restored counter can lag a populated index even when all counts match.
  -- Gaps are valid after retention, but reusing a sequence breaks pagination.
  if indexed and rows>0 then
    local tail=redis.call("ZREVRANGE",KEYS[12],0,0,"WITHSCORES")
    local highest=tonumber(tail[2])
    if not highest or highest<1 or highest~=math.floor(highest) or highest>counter then return {-6,"{}"} end
  end
  -- Bounded opportunistic deletion. Expired rows are never returned, even
  -- when the physical purge backlog is larger than a single batch.
  local expired=redis.call("ZRANGEBYSCORE",KEYS[13],"-inf",now,"LIMIT",0,64)
  for _,key in ipairs(expired) do
    local raw=redis.call("HGET",KEYS[8],key)
    if not raw then return {-6,"{}"} end
    local item=cjson.decode(raw)
    if not directRow(item) or item.expiresAt>now or tonumber(redis.call("ZSCORE",KEYS[12],key))~=item.sequence then return {-6,"{}"} end
    if tonumber(redis.call("ZSCORE",KEYS[13],key))~=item.expiresAt then return {-6,"{}"} end
  end
  -- A Lua early return does not roll back writes. Validate the whole batch first.
  for _,key in ipairs(expired) do
    redis.call("HDEL",KEYS[8],key)
    redis.call("ZREM",KEYS[12],key)
    redis.call("ZREM",KEYS[13],key)
  end
  count=redis.call("HLEN",KEYS[8])
  if action=="receipt" then
    local eventId=ARGV[17] or ""
    local fingerprint=ARGV[18] or ""
    if #eventId~=32 or #fingerprint~=64 then return {0,"{}"} end
    local raw=redis.call("HGET",KEYS[8],ARGV[10])
    if not raw then return {1,cjson.encode({state="unknown",eventId=eventId})} end
    local item=cjson.decode(raw)
    if not directRow(item) or item.sequence>counter or tonumber(redis.call("ZSCORE",KEYS[12],ARGV[10]))~=item.sequence or tonumber(redis.call("ZSCORE",KEYS[13],ARGV[10]))~=item.expiresAt then return {-6,"{}"} end
    if item.senderAccountId~=ARGV[1] or item.peerAccountId~=ARGV[2] or item.senderDeviceId~=ARGV[4] or item.content.sender_key~=ARGV[6] or item.eventId~=eventId then return {0,"{}"} end
    if item.fingerprint~=fingerprint then return {-2,"{}"} end
    if item.expiresAt<=now then return {1,cjson.encode({state="unknown",eventId=eventId})} end
    return {1,cjson.encode({state="accepted",eventId=eventId,sequence=item.sequence,fingerprint=item.fingerprint})}
  end
  if action=="history" then
    local scan=redis.call("ZRANGEBYSCORE",KEYS[12],"("..ARGV[12],"+inf","WITHSCORES","LIMIT",0,81)
    local page={}
    local nextAfter=after
    local scanned=0
    for i=1,math.min(160,#scan),2 do
      local raw=redis.call("HGET",KEYS[8],scan[i])
      if not raw then return {-6,"{}"} end
      local item=cjson.decode(raw)
      if not directRow(item) or item.sequence~=tonumber(scan[i+1]) or item.sequence<=nextAfter or item.sequence>counter or
         tonumber(redis.call("ZSCORE",KEYS[13],scan[i]))~=item.expiresAt then return {-6,"{}"} end
      nextAfter=item.sequence
      scanned=scanned+1
      if item.expiresAt>now and permitted(item) then table.insert(page,item) end
      if #page==20 then break end
    end
    -- The next request uses an exclusive sequence cursor. A tie across
    -- either the visible page or scan limit would silently skip a row.
    local hasMore=(#scan/2)>scanned
    if hasMore and tonumber(scan[scanned*2+2])==nextAfter then return {-6,"{}"} end
    return {1,cjson.encode({events=page,nextAfter=nextAfter,hasMore=hasMore})}
  end
else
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
  if mode=="direct" and (not directRow(old) or tonumber(redis.call("ZSCORE",KEYS[12],ARGV[10]))~=old.sequence or tonumber(redis.call("ZSCORE",KEYS[13],ARGV[10]))~=old.expiresAt) then return {-6,"{}"} end
  if old.fingerprint~=record.fingerprint then return {-2,"{}"} end
  return {1,cjson.encode({eventId=old.eventId,sequence=old.sequence,duplicate=true})}
end
if count>=(mode=="direct" and 2048 or 64) then return {-4,"{}"} end
if mode=="direct" and tonumber(redis.call("GET",KEYS[9]) or "0")>=1000000000000 then return {-6,"{}"} end
record.sequence=redis.call("INCR",KEYS[9])
redis.call("HSET",KEYS[8],ARGV[10],cjson.encode(record))
if mode=="direct" then
  redis.call("ZADD",KEYS[12],record.sequence,ARGV[10])
  redis.call("ZADD",KEYS[13],record.expiresAt,ARGV[10])
  redis.call("PERSIST",KEYS[9])
  refreshDirectExpiry()
else
  redis.call("EXPIRE",KEYS[8],691200)
  redis.call("EXPIRE",KEYS[9],691200)
end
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
    expiresAt:request.createdAt+(policy?DIRECT_MESSAGE_RETENTION_MS:EXPERIMENTAL_MESSAGE_RETENTION_MS),
    fingerprint:digest(policy?directMessageIdentity(origin,actor,request as DirectSend):experimentalMessageIdentity(origin,actor,request)),
    proof:{authVersion:version,timestamp:request.timestamp,nonce:request.nonce,signature:request.signature},
  }:{}
  const eventKey=request.action==="send"||request.action==="receipt"?digest(JSON.stringify([actor,own.deviceId,request.eventId])):""
  const keys=["user:"+actor,"user:"+peer,registry(actor),registry(peer),"user:"+actor+":friends","user:"+peer+":friends",
    namespace+"-message-nonce:"+digest(JSON.stringify([actor,own.deviceId,request.nonce])),
    policy?"e2ee:direct-messages:"+roomDigest:"e2ee:experimental-messages:"+roomDigest,namespace+"-message-sequence:"+roomDigest,generationKey,policyKey]
  if(policy)keys.push("e2ee:direct-sequence-index:"+roomDigest,"e2ee:direct-expiry-index:"+roomDigest,"e2ee:direct-index-version:"+roomDigest)
  const [status,raw]=await db.eval(experimentalMessageAtomic,keys,[actor,peer,String(version),own.deviceId,own.ed25519,own.curve25519,
    request.action,String(request.timestamp),request.roomId,eventKey,JSON.stringify(record),String(request.action==="history"?request.after:0),generation.data,mode,typeof rawPolicy==="string"?rawPolicy:"",activationId,request.action==="receipt"?request.eventId:"",request.action==="receipt"?request.fingerprint:""]) as [number|string,unknown]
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
