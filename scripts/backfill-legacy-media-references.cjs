// Staging only. Dry run by default. Never deletes files, changes flags or
// writes the cleanup readiness marker. Run with all writers/cleanup quiesced.
const {createHash}=require("node:crypto");
const {Redis}=require("@upstash/redis");
const assert=require("node:assert/strict");
const marker="staging:media:legacy-reference-index:v1";
const prefix="staging:";
const args=process.argv.slice(2);
const apply=args.includes("--apply");
const digest=value=>createHash("sha256").update(value).digest("hex");
const id=/^[A-Za-z0-9_-]{1,128}$/;
function validChatKey(key){
  if(typeof key!=="string"||!key.startsWith(prefix+"chat:")||!key.endsWith(":messages"))return false;
  const chat=key.slice((prefix+"chat:").length,-9);
  if(chat.startsWith("group--"))return id.test(chat.slice(7));
  const pair=chat.split("--");
  return pair.length===2&&pair[0]!==pair[1]&&pair.every(value=>id.test(value));
}
function legacyUrl(value){
  if(typeof value!=="string"||value.length>4096)return false;
  try{
    const u=new URL(value),decoded=decodeURIComponent(u.pathname),segments=decoded.split("/");
    if(decoded.includes("\\")||segments.some(segment=>segment==="."||segment===".."||/%[a-f0-9]{2}/i.test(segment)))return false;
    return u.protocol==="https:"&&!u.username&&!u.password&&!u.port&&!u.search&&!u.hash&&u.pathname.length>1&&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.public\.blob\.vercel-storage\.com$/i.test(u.hostname)&&
      !["e2ee","community-encrypted"].includes(segments[1]?.toLowerCase());
  }catch{return false;}
}
const register = `
-- chatplus-legacy-reference-backfill-v1
if redis.call("EXISTS",KEYS[3])==1 then return -3 end
if not redis.call("ZSCORE",KEYS[1],ARGV[1]) then return -1 end
local state=redis.call("GET",KEYS[2])
if state and state~="attached" then return -2 end
redis.call("SADD",KEYS[2]..":refs",KEYS[1].."|"..ARGV[2])
redis.call("SET",KEYS[2],"attached")
return 1
`;
async function walk(redis,visit){
  let cursor="0",keys=0,rows=0,refs=0,issues=0;
  const aliases=new Map();
  do{
    const page=await redis.scan(cursor,{match:prefix+"chat:*:messages",count:100});
    cursor=String(page[0]);
    for(const key of page[1]){
      keys++;
      if(!validChatKey(key)){issues++;continue;}
      let rowCursor="0";
      do{
        const batch=await redis.zscan(key,rowCursor,{count:100});
        rowCursor=String(batch[0]);
        assert.equal(batch[1].length%2,0,"Unexpected sorted-set scan format");
        for(let i=0;i<batch[1].length;i+=2){
          rows++;
          const raw=batch[1][i];
          let message;
          try{message=JSON.parse(raw)}catch{issues++;continue;}
          if(!message||typeof message.id!=="string"||!message.id){issues++;continue;}
          if(!message.mediaUrl||message.isDeleted)continue;
          if(!legacyUrl(message.mediaUrl)){
            // Foreign URLs are not managed by the legacy deletion worker.
            // Ambiguous or encrypted paths on a Blob host require review.
            try{if(new URL(message.mediaUrl).hostname.endsWith(".public.blob.vercel-storage.com"))issues++;}catch{issues++;}
            continue;
          }
          const url=message.mediaUrl;
          const parsed=new URL(url);
          const alias=digest(parsed.hostname.toLowerCase()+decodeURIComponent(parsed.pathname));
          const rawHash=digest(url);
          if(aliases.has(alias)&&aliases.get(alias)!==rawHash){issues++;continue;}
          aliases.set(alias,rawHash);
          refs++;
          const state=prefix+"media:legacy-state:"+rawHash;
          const current=await redis.get(state);
          if(current&&current!=="attached"){issues++;continue;}
          if(visit&&!await visit(key,raw,message.id,state))issues++;
        }
      }while(rowCursor!=="0");
    }
  }while(cursor!=="0");
  return {keys,rows,refs,issues};
}
async function main(){
  assert.ok(args.every(a=>a==="--apply"),"Unsupported option");
  assert.equal(process.env.REDIS_KEY_PREFIX,prefix,"Only an explicitly isolated staging namespace is supported");
  if(apply)assert.equal(process.env.LEGACY_MEDIA_MIGRATION_CONFIRM,"staging-writers-quiesced","Quiesce all staging writers and cleanup before applying");
  const url=process.env.UPSTASH_REDIS_REST_URL,token=process.env.UPSTASH_REDIS_REST_TOKEN;
  assert.ok(url&&token,"Staging Redis connection required");
  const redis=new Redis({url,token,automaticDeserialization:false});
  assert.equal(await redis.get(marker),null,"Cleanup readiness marker must be absent");
  const audit=await walk(redis);
  console.log(JSON.stringify({mode:"audit",...audit}));
  if(audit.issues)throw Error("Resolve historical index conflicts before applying");
  if(!apply)return;
  const applied=await walk(redis,async(key,raw,id,state)=>Number(await redis.eval(register,[key,state,marker],[raw,id]))===1);
  console.log(JSON.stringify({mode:"apply",...applied}));
  if(applied.issues)throw Error("Reference backfill incomplete");
  const verified=await walk(redis,async(key,_raw,id,state)=>Number(await redis.sismember(state+":refs",key+"|"+id))===1);
  console.log(JSON.stringify({mode:"verify",...verified}));
  if(verified.issues||verified.refs!==applied.refs||verified.rows!==applied.rows||verified.keys!==applied.keys)throw Error("Verification incomplete or source changed");
  console.log("Backfill verified on scanned rows; cleanup remains disabled pending independent approval.");
}
if(require.main===module)main().catch(()=>{console.error("Legacy media reference migration did not complete. Cleanup remains disabled.");process.exitCode=1;});
module.exports={validChatKey,legacyUrl,walk,register};
