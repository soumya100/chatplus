// Read-only inventory for a disposable staging friendship. No migration,
// activation, plaintext export, Redis write, or production endpoint.
const {createHash,createHmac}=require("node:crypto");
const {target}=require("./migrate-staging-e2ee-policy.cjs");
const digest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const MAX_ROWS=128;
const MAX_BYTES=1024*1024;
function inventoryKeys(scope){
  const [a,b]=scope.pair;
  const aliases=[a+"--"+b,b+"--"+a];
  return [scope.policyKey,"staging:e2ee:friendship-generation:"+digest(scope.pair),
    "staging:user:"+a+":friends","staging:user:"+b+":friends",
    ...aliases.map(id=>"staging:chat:"+id+":messages"),
    ...aliases.map(id=>"staging:chat:"+id+":delivery:outbox"),
    scope.policyKey+":legacy-upload-valid-until"];
}
// Read the exact bounded snapshot atomically. Raw rows go only to the
// authorized operator process for HMAC and classification, never stdout.
const legacyInventoryAtomic = `
if #KEYS~=9 or #ARGV~=2 then return {0} end
for _,key in ipairs(KEYS) do if string.sub(key,1,8)~="staging:" then return {0} end end
if redis.call("EXISTS",KEYS[1])==1 then return {0} end
local generation=redis.call("GET",KEYS[2])
if not generation or #generation~=64 or not string.match(generation,"^[0-9a-f]+$") then return {0} end
if redis.call("SISMEMBER",KEYS[3],ARGV[2])~=1 or redis.call("SISMEMBER",KEYS[4],ARGV[1])~=1 then return {0} end
local a=redis.call("ZCARD",KEYS[5])
local b=redis.call("ZCARD",KEYS[6])
if a+b>128 then return {2,a,b} end
local rows1=redis.call("ZRANGE",KEYS[5],0,-1,"WITHSCORES")
local rows2=redis.call("ZRANGE",KEYS[6],0,-1,"WITHSCORES")
local bytes=0
for _,rows in ipairs({rows1,rows2}) do
  for i=1,#rows,2 do bytes=bytes+#rows[i]+#rows[i+1] end
end
if bytes>1048576 then return {2,a,b} end
local out1=redis.call("ZCARD",KEYS[7])
local out2=redis.call("ZCARD",KEYS[8])
local watermark=redis.call("GET",KEYS[9]) or ""
local clock=redis.call("TIME")
local now=tonumber(clock[1])*1000+math.floor(tonumber(clock[2])/1000)
return {1,generation,rows1,rows2,out1,out2,watermark,tostring(now)}
`;
function summarize(snapshot,scope,secret){
  if(!Array.isArray(snapshot))throw Error("Invalid inventory response.");
  if(Number(snapshot[0])===2)return {state:"oversized",counts:[Number(snapshot[1]),Number(snapshot[2])]};
  if(Number(snapshot[0])!==1||snapshot.length!==8)throw Error("Inventory blocked.");
  if(typeof secret!=="string"||!/^[a-f0-9]{64}$/.test(secret))throw Error("A dedicated 32-byte hex inventory HMAC key is required.");
  const [,generation,left,right,out1,out2,watermark,clock]=snapshot;
  const now=Number(clock),outbox=[Number(out1),Number(out2)];
  if(typeof generation!=="string"||!/^[a-f0-9]{64}$/.test(generation)||!Number.isSafeInteger(now)||now<=0||
     outbox.some(n=>!Number.isSafeInteger(n)||n<0)||typeof watermark!=="string"||
     !Array.isArray(left)||!Array.isArray(right)||left.length%2||right.length%2||
     (left.length+right.length)/2>MAX_ROWS||[...left,...right].some(x=>typeof x!=="string")||
     [...left,...right].reduce((n,x)=>n+Buffer.byteLength(x),0)>MAX_BYTES)throw Error("Invalid inventory response.");
  const counts={canonical:left.length/2,reverse:right.length/2,unique:0,duplicates:0,conflicts:0,malformed:0,expired:0,attachments:0,relations:0,features:0,deleted:0};
  const seen=new Map();
  for(const rows of [left,right]){
    for(let i=0;i<rows.length;i+=2){
      const raw=rows[i],score=Number(rows[i+1]);
      let m;
      try{m=JSON.parse(raw);}catch{counts.malformed++;continue;}
      if(!m||typeof m!=="object"||Array.isArray(m)||typeof m.id!=="string"||!m.id||m.id.length>128||
        typeof m.text!=="string"||m.text.length>2000||!Number.isSafeInteger(m.timestamp)||m.timestamp<=0||m.timestamp!==score||m.timestamp>now||
        !scope.pair.includes(m.senderId)||!scope.pair.includes(m.receiverId)||m.senderId===m.receiverId||
        (m.expiresAt!==undefined&&(!Number.isSafeInteger(m.expiresAt)||m.expiresAt<=m.timestamp))){
        counts.malformed++;continue;
      }
      if(seen.has(m.id)){
        if(seen.get(m.id)===raw)counts.duplicates++;else counts.conflicts++;
        continue;
      }
      seen.set(m.id,raw);counts.unique++;
      if(m.expiresAt!==undefined&&m.expiresAt<=now)counts.expired++;
      if(m.mediaUrl!==undefined||m.mediaType!==undefined||m.fileName!==undefined||m.fileSize!==undefined||m.duration!==undefined)counts.attachments++;
      if(m.replyTo!==undefined||m.reactions!==undefined||m.isEdited||m.isPinned)counts.relations++;
      if(m.featureType!==undefined||m.featureId!==undefined||m.communityId!==undefined||m.communityAnnouncementId!==undefined)counts.features++;
      if(m.isDeleted)counts.deleted++;
    }
  }
  const uploadUntil=watermark===""?0:Number(watermark);
  const uploadWindowClear=Number.isSafeInteger(uploadUntil)&&uploadUntil>=0&&uploadUntil<=now;
  // Domain-separated keyed integrity checkpoint. No unkeyed text hash or
  // plaintext leaves the operator process. Exclude clock so unchanged rows
  // can be compared on rerun; counts may change as messages expire.
  const checkpoint=createHmac("sha256",Buffer.from(secret,"hex")).update(JSON.stringify(["chatplus-legacy-inventory-v1",scope.origin,scope.pair,generation,left,right,outbox,watermark])).digest("hex");
  return {state:"inventoried",counts,outbox,uploadWindowClear,checkpoint};
}
async function run(env,redis){
  const scope=target(env);
  const secret=env.E2EE_LEGACY_INVENTORY_HMAC_KEY;
  if(typeof secret!=="string"||!/^[a-f0-9]{64}$/.test(secret))throw Error("A dedicated inventory key is required.");
  const snapshot=await redis.eval(legacyInventoryAtomic,inventoryKeys(scope),scope.pair);
  return summarize(snapshot,scope,secret);
}
if(require.main===module){
  (async()=>{
    target(process.env);
    const {Redis}=require("@upstash/redis");
    const url=process.env.UPSTASH_REDIS_REST_URL,token=process.env.UPSTASH_REDIS_REST_TOKEN;
    if(!url||!token||new URL(url).protocol!=="https:")throw Error("Staging Redis credentials required.");
    console.log(JSON.stringify(await run(process.env,new Redis({url,token,automaticDeserialization:false}))));
  })().catch(()=>{console.error("Legacy inventory refused or failed; no message contents logged.");process.exitCode=1;});
}
module.exports={inventoryKeys,legacyInventoryAtomic,summarize,run};
