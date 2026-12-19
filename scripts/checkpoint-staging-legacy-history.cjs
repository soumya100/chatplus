// Durable operator-side checkpoint receipt. No Redis writes or migration.
// Linux/POSIX private directory, atomic no-overwrite publication, fsync.
const fs=require("node:fs/promises");
const {constants}=require("node:fs");
const path=require("node:path");
const {createHmac,timingSafeEqual,randomBytes}=require("node:crypto");
const {z}=require("zod");
const {target}=require("./migrate-staging-e2ee-policy.cjs");
const {run:inventory}=require("./audit-staging-legacy-history.cjs");
const hex=z.string().regex(/^[a-f0-9]{64}$/);
const count=z.number().int().nonnegative().max(128);
const counts=z.object({canonical:count,reverse:count,unique:count,duplicates:count,conflicts:count,malformed:count,expired:count,attachments:count,relations:count,features:count,deleted:count}).strict();
const receiptSchema=z.object({version:z.literal(1),scopeTag:hex,checkpoint:hex,capturedAt:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  counts,outbox:z.tuple([z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)]),uploadWindowClear:z.boolean(),mac:hex}).strict();
const mac=(secret,domain,fields)=>createHmac("sha256",Buffer.from(secret,"hex")).update(JSON.stringify([domain,...fields])).digest("hex");
const equal=(a,b)=>timingSafeEqual(Buffer.from(a,"hex"),Buffer.from(b,"hex"));
function scopeTag(scope,secret){
  return mac(secret,"chatplus-legacy-checkpoint-scope-v1",[scope.origin,scope.pair,scope.policyKey]);
}
function signReceipt(record,secret){
  return mac(secret,"chatplus-legacy-checkpoint-receipt-v1",[record.version,record.scopeTag,record.checkpoint,record.capturedAt,record.counts,record.outbox,record.uploadWindowClear]);
}
function createReceipt(result,scope,secret,now=Date.now()){
  if(result.state!=="inventoried")throw Error("Source not inventoried.");
  const record={version:1,scopeTag:scopeTag(scope,secret),checkpoint:result.checkpoint,capturedAt:now,counts:result.counts,outbox:result.outbox,uploadWindowClear:result.uploadWindowClear};
  return receiptSchema.parse({...record,mac:signReceipt(record,secret)});
}
function parseReceipt(raw,scope,secret){
  const r=receiptSchema.parse(JSON.parse(raw));
  if(!equal(r.scopeTag,scopeTag(scope,secret))||!equal(r.mac,signReceipt(r,secret)))throw Error("Checkpoint authentication failed.");
  return r;
}
function reconcile(receipt,result){
  if(result.state!=="inventoried")return "source-unavailable";
  if(!equal(receipt.checkpoint,result.checkpoint))return "source-changed";
  if(JSON.stringify(receipt.counts)!==JSON.stringify(result.counts)||JSON.stringify(receipt.outbox)!==JSON.stringify(result.outbox)||receipt.uploadWindowClear!==result.uploadWindowClear)return "classification-changed";
  return "matched";
}
async function privateDirectory(dir){
  if(typeof process.getuid!=="function"||!constants.O_NOFOLLOW||!path.isAbsolute(dir||""))throw Error("Private absolute POSIX checkpoint directory required.");
  const absolute=path.resolve(dir);
  if(await fs.realpath(absolute)!==absolute)throw Error("Checkpoint directory must not be a symlink.");
  const stat=await fs.lstat(absolute);
  if(!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&0o077)!==0)throw Error("Checkpoint directory must be owned by the operator and private.");
  return absolute;
}
async function readReceipt(file,scope,secret){
  let handle;
  try{handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}
  catch(error){if(error.code==="ENOENT")return null;throw error;}
  try{
    const stat=await handle.stat();
    if(!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o077)!==0||stat.size<1||stat.size>8192)throw Error("Invalid checkpoint file.");
    // Bounded read even if a local writer races the size check.
    const buffer=Buffer.alloc(8193);
    const {bytesRead}=await handle.read(buffer,0,buffer.length,0);
    if(bytesRead!==stat.size||bytesRead>8192)throw Error("Checkpoint changed during read.");
    return parseReceipt(buffer.subarray(0,bytesRead).toString("utf8"),scope,secret);
  }finally{await handle.close();}
}
async function syncDirectory(dir){
  const handle=await fs.open(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{await handle.sync();}finally{await handle.close();}
}
async function publish(dir,file,receipt){
  const temp=path.join(dir,".checkpoint-"+randomBytes(16).toString("hex")+".tmp");
  let created=false;
  try{
    const handle=await fs.open(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    created=true;
    try{await handle.writeFile(JSON.stringify(receipt)+"\n","utf8");await handle.sync();}finally{await handle.close();}
    try{await fs.link(temp,file);}catch(error){if(error.code==="EEXIST")return false;throw error;}
    await syncDirectory(dir);
    return true;
  }finally{if(created)await fs.unlink(temp);}
}
async function run(env,redis){
  const scope=target(env),secret=hex.parse(env.E2EE_LEGACY_INVENTORY_HMAC_KEY);
  const action=env.E2EE_LEGACY_CHECKPOINT_ACTION||"verify";
  if(action!=="capture"&&action!=="verify")throw Error("Unsupported checkpoint action.");
  const dir=await privateDirectory(env.E2EE_LEGACY_CHECKPOINT_DIR);
  // Stable scope filename independent of the secret: wrong keys must fail
  // authentication rather than silently create a second baseline.
  const file=path.join(dir,scope.policyKey.slice("staging:e2ee:conversation-policy:".length)+".json");
  let receipt=await readReceipt(file,scope,secret);
  if(!receipt&&action==="verify")return {state:"missing"};
  const result=await inventory(env,redis);
  if(result.state!=="inventoried")return {state:"source-unavailable"};
  if(!receipt){
    const candidate=createReceipt(result,scope,secret);
    const created=await publish(dir,file,candidate);
    receipt=await readReceipt(file,scope,secret);
    if(!receipt)throw Error("Checkpoint publication not confirmed.");
    if(created){
      if(!equal(receipt.mac,candidate.mac))throw Error("Checkpoint replaced after publication.");
      return {state:"captured",checkpoint:receipt.checkpoint};
    }
  }
  const state=reconcile(receipt,result);
  // A retry after a lost reply or failed directory sync can safely confirm
  // the immutable receipt. Never silently overwrite a changed source.
  if(state==="matched"&&action==="capture")await syncDirectory(dir);
  return {state:state==="matched"&&action==="capture"?"already-captured":state,checkpoint:receipt.checkpoint};
}
if(require.main===module){
  (async()=>{
    target(process.env);
    const {Redis}=require("@upstash/redis");
    const url=process.env.UPSTASH_REDIS_REST_URL,token=process.env.UPSTASH_REDIS_REST_TOKEN;
    if(!url||!token||new URL(url).protocol!=="https:")throw Error("Staging Redis credentials required.");
    const result=await run(process.env,new Redis({url,token,automaticDeserialization:false}));
    console.log(JSON.stringify(result));
    if(!["captured","already-captured","matched"].includes(result.state))process.exitCode=1;
  })().catch(()=>{console.error("Legacy checkpoint refused or failed; no source contents logged.");process.exitCode=1;});
}
module.exports={createReceipt,parseReceipt,reconcile,run};
