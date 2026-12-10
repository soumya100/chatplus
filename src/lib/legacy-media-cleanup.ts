import {db} from "@/lib/db"
import {del} from "@vercel/blob"
import {isLegacyBlobUrl,legacyMediaStateKey,LEGACY_MEDIA_INDEX_MARKER} from "@/lib/legacy-media-state"

// Claim and ref-count check are one transaction with concurrent send writes.
// A deletion failure leaves the claim and job intact. A completed claim is
// durable so a late upload callback cannot resurrect a removed URL.
const atomicClaimLegacyCleanup = `
-- chatplus-legacy-cleanup-claim-v1
local score=redis.call("ZSCORE",KEYS[1],ARGV[1])
if not score or tonumber(score)>tonumber(ARGV[2]) then return 0 end
if redis.call("GET",KEYS[4])~="verified-v1" then
  redis.call("ZADD",KEYS[1],ARGV[4],ARGV[1])
  return -1
end
if ARGV[3]=="1" and redis.call("EXISTS",KEYS[3])==1 then
  redis.call("ZADD",KEYS[1],ARGV[4],ARGV[1])
  return -1
end
if redis.call("SCARD",KEYS[2]..":refs")>0 then
  redis.call("ZADD",KEYS[1],ARGV[4],ARGV[1])
  return -1
end
local state=redis.call("GET",KEYS[2])
if state=="deleted" then redis.call("ZREM",KEYS[1],ARGV[1]);return 0 end
if state and state~="attached" and state~="deleting" then return -1 end
redis.call("SET",KEYS[2],"deleting")
return 1
`
const atomicFinishLegacyCleanup = `
-- chatplus-legacy-cleanup-finish-v1
if redis.call("GET",KEYS[2])~="deleting" then return 0 end
redis.call("SET",KEYS[2],"deleted")
redis.call("ZREM",KEYS[1],ARGV[1])
return 1
`

export async function processLegacyCleanupJob(serialized:string,url:string,policyKey?:string):Promise<"deleted"|"deferred"|"skipped">{
  if(!isLegacyBlobUrl(url))return "skipped"
  const now=Date.now()
  const state=legacyMediaStateKey(url)
  const keys=["media:cleanup",state,policyKey||state,LEGACY_MEDIA_INDEX_MARKER]
  const claim=Number(await db.eval(atomicClaimLegacyCleanup,keys,[serialized,String(now),policyKey?"1":"0",String(now+60*60*1000)]))
  if(claim===-1)return "deferred"
  if(claim!==1)return "skipped"
  await del(url)
  await db.eval(atomicFinishLegacyCleanup,keys,[serialized])
  return "deleted"
}
