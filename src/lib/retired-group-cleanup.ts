import {db} from "@/lib/db"
import {conversationPolicyKey} from "@/lib/e2ee/conversation-policy"
import {isLegacyBlobUrl,legacyMediaStateKey} from "@/lib/legacy-media-state"

const QUEUE="media:retired-groups"
const BATCH=50
const RETRY=60*60*1000

// Exact archived row removal, original reference release and cleanup enqueue
// are atomic. A retired group's active history is never read by this worker.
const atomicRetiredGroupRow = `
-- chatplus-retired-group-row-v1
if not redis.call("ZSCORE",KEYS[1],ARGV[1]) then return 0 end
if redis.call("EXISTS",KEYS[3],KEYS[4])>0 then
  redis.call("ZADD",KEYS[1],ARGV[3],ARGV[1])
  return -1
end
if ARGV[4]~="" then
  if not redis.call("ZSCORE",KEYS[2],ARGV[4]) then return 0 end
  if ARGV[6]~="" then
    redis.call("SREM",KEYS[7]..":refs",KEYS[5].."|"..ARGV[5])
    redis.call("ZADD",KEYS[6],ARGV[2],ARGV[6])
  end
  redis.call("ZREM",KEYS[2],ARGV[4])
end
if redis.call("ZCARD",KEYS[2])==0 then
  redis.call("DEL",KEYS[2])
  redis.call("ZREM",KEYS[1],ARGV[1])
else
  redis.call("ZADD",KEYS[1],ARGV[3],ARGV[1])
end
return 1
`

export async function processRetiredGroups(){
  const now=Date.now()
  let retiredRows=0,retiredDeferred=0
  const due=await db.zrange(QUEUE,"-inf",now,{byScore:true,offset:0,count:10}) as unknown[]
  for(const value of due){
    const groupId=typeof value==="string"?value:""
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(groupId)){retiredDeferred++;continue}
    const chatId="group--"+groupId,chatKey="chat:"+chatId+":messages",archive="media:retired-group:"+groupId+":messages"
    const policy=conversationPolicyKey(chatId),groupKey="group:"+groupId
    if(await db.exists(groupKey)||await db.exists(policy)){
      await db.zadd(QUEUE,{score:now+RETRY,member:groupId});retiredDeferred++;continue
    }
    const rows=await db.zrange(archive,0,BATCH-1) as unknown[]
    const mutate=(raw:string,id:string,job:string,url:string)=>db.eval(atomicRetiredGroupRow,[QUEUE,archive,groupKey,policy,chatKey,"media:cleanup",legacyMediaStateKey(url)],[groupId,String(now),String(now+RETRY),raw,id,job])
    if(!rows.length){if(Number(await mutate("","","",""))<0)retiredDeferred++;continue}
    for(const row of rows){
      const raw=typeof row==="string"?row:JSON.stringify(row)
      let message:Message
      try{message=JSON.parse(raw) as Message}catch{retiredDeferred++;continue}
      if(!message||typeof message.id!=="string"){retiredDeferred++;continue}
      const url=isLegacyBlobUrl(message.mediaUrl)?message.mediaUrl:""
      const job=url?JSON.stringify({url,chatKey,queuedAt:now}):""
      const result=Number(await mutate(raw,message.id,job,url))
      if(result===1)retiredRows++
      else if(result<0){retiredDeferred++;break}
    }
    // Malformed rows are preserved for operator review and cannot starve other groups.
    if(await db.zscore(QUEUE,groupId)!=null)await db.zadd(QUEUE,{score:now+RETRY,member:groupId})
  }
  return {retiredRows,retiredDeferred}
}
