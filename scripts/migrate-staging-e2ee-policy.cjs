// Offline operator utility. No HTTP route, no production activation.
// Dry-run by default; one configured disposable staging pair only.
const {createHash}=require("node:crypto");
const {z}=require("zod");
const {validateStagingOrigin}=require("./staging-target.cjs");
const V1="chatplus-e2ee-direct-v1:",V2="chatplus-e2ee-direct-v2:";
const hash=s=>createHash("sha256").update(s).digest("hex");
const digest=v=>hash(JSON.stringify(v));
const account=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).refine(s=>!s.includes("--"));
const hex64=z.string().regex(/^[a-f0-9]{64}$/);
const policySchema=z.object({version:z.literal(1),mode:z.literal("encrypted-direct"),participants:z.tuple([account,account]),generation:hex64,
  activationId:z.string().regex(/^[a-f0-9]{32}$/),roomId:z.string().regex(/^!chatplus-direct-[a-f0-9]{64}:chatplus\.invalid$/),
  activatedAt:z.number().int().positive().max(Number.MAX_SAFE_INTEGER)}).strict();

function target(env){
  const origin=validateStagingOrigin(env);
  if(origin!=="https://chatplus-git-staging-soumya100s-projects.vercel.app"||env.REDIS_KEY_PREFIX!=="staging:"||
     env.GITHUB_REF_NAME!=="staging"||env.VERCEL_ENV!=="preview"||env.VERCEL_GIT_COMMIT_REF!=="staging")throw Error("Dedicated staging context required.");
  const pair=z.tuple([account,account]).parse((env.E2EE_STAGING_CUTOVER_PAIR||"").split(",")).sort();
  if(pair[0]===pair[1])throw Error("Distinct disposable participants required.");
  return {origin,pair,policyKey:"staging:e2ee:conversation-policy:"+digest(["direct",...pair])};
}
function plan(raw,scope,now=Date.now()){
  if(typeof raw!=="string"||raw.length>2048||(!raw.startsWith(V1)&&!raw.startsWith(V2)))throw Error("No supported permanent direct policy.");
  const payload=raw.slice(V1.length);
  const p=policySchema.parse(JSON.parse(payload));
  if(p.participants[0]!==scope.pair[0]||p.participants[1]!==scope.pair[1]||p.activatedAt>now||
     p.roomId!=="!chatplus-direct-"+digest(["chatplus-e2ee-direct-room-v1",scope.origin,...scope.pair,p.generation,p.activationId])+":chatplus.invalid")throw Error("Policy scope mismatch.");
  const room=digest(["direct",scope.origin,p.roomId,p.activationId]);
  const keys=[scope.policyKey,"staging:e2ee:friendship-generation:"+digest(scope.pair),
    ...scope.pair.map(id=>"staging:user:"+id+":friends"),
    "staging:e2ee:direct-messages:"+room,"staging:e2ee:direct-message-sequence:"+room,
    "staging:e2ee:direct-sequence-index:"+room,"staging:e2ee:direct-expiry-index:"+room,"staging:e2ee:direct-index-version:"+room];
  return {keys,before:V1+payload,after:V2+payload,generation:p.generation,pair:scope.pair,activatedAt:p.activatedAt,
    confirmation:digest(["chatplus-policy-migration-v1",scope.origin,scope.policyKey,V1+payload])};
}

// A single Redis transaction verifies the exact policy and current friendship.
// Only the policy envelope may change. No history/key/index/TTL is rewritten.
// Indexed or completely empty rooms only; unknown layouts need separate review.
const migrateAtomic = `
if #KEYS~=9 then return "blocked" end
for _,key in ipairs(KEYS) do if string.sub(key,1,8)~="staging:" then return "blocked" end end
local before,after=ARGV[1],ARGV[2]
local v1,v2="chatplus-e2ee-direct-v1:","chatplus-e2ee-direct-v2:"
if string.sub(before,1,#v1)~=v1 or after~=v2..string.sub(before,#v1+1) then return "blocked" end
local current=redis.call("GET",KEYS[1])
if (current~=before and current~=after) or redis.call("TTL",KEYS[1])~=-1 then return "blocked" end
if redis.call("GET",KEYS[2])~=ARGV[3] or redis.call("SISMEMBER",KEYS[3],ARGV[5])~=1 or redis.call("SISMEMBER",KEYS[4],ARGV[4])~=1 then return "blocked" end
local clock=redis.call("TIME")
local now=tonumber(clock[1])*1000+math.floor(tonumber(clock[2])/1000)
local activated=tonumber(ARGV[6])
if not activated or activated>now then return "blocked" end
local rows=redis.call("HLEN",KEYS[5])
local counterRaw=redis.call("GET",KEYS[6])
local counter=tonumber(counterRaw or "0")
local seq=redis.call("ZCARD",KEYS[7])
local expiry=redis.call("ZCARD",KEYS[8])
local marker=redis.call("GET",KEYS[9])
if not counter or counter<0 or counter~=math.floor(counter) or counter>1000000000000 or rows>2048 then return "blocked" end
if marker then
  if marker~="v1" or redis.call("TTL",KEYS[9])~=-1 or rows~=seq or rows~=expiry or
     (counterRaw and redis.call("TTL",KEYS[6])~=-1) or (rows>0 and counter==0) then return "blocked" end
  local highest=redis.call("ZREVRANGE",KEYS[7],0,0,"WITHSCORES")
  if #highest==2 and tonumber(highest[2])>counter then return "blocked" end
  -- Verify membership of both indexes without loading ciphertext into Lua.
  local members=redis.call("ZRANGE",KEYS[7],0,-1)
  for _,member in ipairs(members) do
    if redis.call("HEXISTS",KEYS[5],member)~=1 or not redis.call("ZSCORE",KEYS[8],member) then return "blocked" end
  end
elseif rows~=0 or seq~=0 or expiry~=0 or counterRaw then return "blocked" end
if current==after then return "already-v2" end
if ARGV[7]=="inspect" then return "eligible" end
if ARGV[7]~="apply" then return "blocked" end
if not redis.call("SET",KEYS[1],after,"XX","KEEPTTL") then return "blocked" end
return "migrated"
`;

async function run(env,redis){
  const scope=target(env);
  const raw=await redis.get(scope.policyKey);
  const p=plan(raw,scope);
  const apply=env.E2EE_POLICY_MIGRATION_APPLY==="true";
  if(apply&&(env.E2EE_POLICY_MIGRATION_CONFIRM!==p.confirmation||env.E2EE_POLICY_MIGRATION_QUIESCED!=="confirmed-disposable-pair"))throw Error("Explicit matching dry-run confirmation and quiescence attestation required.");
  const result=await redis.eval(migrateAtomic,p.keys,[p.before,p.after,p.generation,...p.pair,String(p.activatedAt),apply?"apply":"inspect"]);
  if(!["eligible","already-v2","migrated"].includes(result))throw Error("Migration blocked: policy or storage state changed or is unsupported.");
  return {state:result,confirmation:p.confirmation};
}
if(require.main===module){
  (async()=>{
    target(process.env);
    const {Redis}=require("@upstash/redis");
    const url=process.env.UPSTASH_REDIS_REST_URL,token=process.env.UPSTASH_REDIS_REST_TOKEN;
    if(!url||!token||new URL(url).protocol!=="https:")throw Error("Staging Redis credentials required.");
    const result=await run(process.env,new Redis({url,token,automaticDeserialization:false}));
    console.log(JSON.stringify(result));
  })().catch(()=>{console.error("Policy migration refused or failed. Inspect staging configuration and rerun dry-run; no secrets logged.");process.exitCode=1;});
}
module.exports={target,plan,run,migrateAtomic};
