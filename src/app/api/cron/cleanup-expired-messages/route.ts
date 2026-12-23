import { db } from "@/lib/db"
import { conversationPolicyKey } from "@/lib/e2ee/conversation-policy"
import { isLegacyBlobUrl, legacyChatIdFromMessageKey, legacyMediaStateKey } from "@/lib/legacy-media-state"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type ExpiryEntry = { chatKey: string; messageId: string; raw: string }

const RETRY_MS=60*60*1000

// Serialize expiry with reservation and enqueue file cleanup before removing
// the message. Never delete an external object before committing its removal.
const atomicExpireLegacy = `
-- chatplus-legacy-expiry-v1
local due=redis.call("ZSCORE",KEYS[2],ARGV[1])
if not due or tonumber(due)>tonumber(ARGV[2]) then return 0 end
if redis.call("EXISTS",KEYS[3])==1 then
  redis.call("ZADD",KEYS[2],ARGV[3],ARGV[1])
  return -1
end
if ARGV[4]=="probe" then return 1 end
if not redis.call("ZSCORE",KEYS[1],ARGV[5]) then
  redis.call("ZADD",KEYS[2],ARGV[3],ARGV[1])
  return -2
end
local ok,message=pcall(cjson.decode,ARGV[5])
if not ok or type(message)~="table" or message.id~=ARGV[6] or type(message.expiresAt)~="number" or message.expiresAt>tonumber(ARGV[2]) then return -2 end
if ARGV[7]~="" then
  if KEYS[5] then redis.call("SREM",KEYS[5]..":refs",KEYS[1].."|"..message.id) end
  redis.call("ZADD",KEYS[4],ARGV[2],ARGV[7])
end
redis.call("ZREM",KEYS[1],ARGV[5])
redis.call("ZREM",KEYS[2],ARGV[1])
return 1
`

function parseMessage(raw: unknown): { message: Message; raw: string } | null {
  const serialized = typeof raw === "string" ? raw : JSON.stringify(raw)
  try { const message=JSON.parse(serialized) as Message; return message&&typeof message.id==="string"?{message,raw:serialized}:null }
  catch { return null }
}

async function migrateLegacyExpiryEntries() {
  const marker = await db.get("chat:expiring:migration-complete")
  if (marker) return

  // One-time backfill for messages created before the expiry index existed.
  // ZADD is idempotent, so an interrupted migration can safely be retried.
  const keys = await db.keys("chat:*:messages") as string[]
  let pipeline = db.pipeline()
  let pending = 0
  for (const chatKey of keys) {
    const chatId=legacyChatIdFromMessageKey(chatKey)
    if(!chatId||await db.exists(conversationPolicyKey(chatId)))continue
    const rows = await db.zrange(chatKey, 0, -1) as unknown[]
    for (const row of rows) {
      const parsed = parseMessage(row)
      if (!parsed || typeof parsed.message.expiresAt !== "number") continue
      const entry: ExpiryEntry = { chatKey, messageId: parsed.message.id, raw: parsed.raw }
      pipeline.zadd("chat:expiring", { score: parsed.message.expiresAt, member: JSON.stringify(entry) })
      pending++
      if (pending >= 250) {
        await pipeline.exec()
        pipeline = db.pipeline()
        pending = 0
      }
    }
  }
  if (pending) await pipeline.exec()
  await db.set("chat:expiring:migration-complete", "1")
}

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET
  const authorization = req.headers.get("authorization")
  if (!secret || authorization !== `Bearer ${secret}`) return Response.json({ message: "Unauthorized" }, { status: 401 })

  try {
    await migrateLegacyExpiryEntries()
    const now = Date.now()
    let inspected = 0
    let deleted = 0
    let deferred = 0
    let queuedMedia = 0
    let batches = 0
    let hasMore = false

    // Process bounded batches so a large backlog can continue on the next run
    // instead of loading every chat history into memory every hour.
    while (batches < 20) {
      const due = await db.zrange("chat:expiring", "-inf", now, { byScore: true, offset: 0, count: 100 }) as unknown[]
      if (!due.length) { hasMore = false; break }
      batches++
      inspected += due.length

      for (const row of due) {
        const indexRaw = typeof row === "string" ? row : JSON.stringify(row)
        let entry: ExpiryEntry
        try { entry = JSON.parse(indexRaw) as ExpiryEntry }
        catch {
          await db.zrem("chat:expiring", indexRaw)
          continue
        }

        const chatId=legacyChatIdFromMessageKey(entry?.chatKey)
        if(!chatId||typeof entry.messageId!=="string"||typeof entry.raw!=="string"){
          await db.zrem("chat:expiring",indexRaw)
          continue
        }
        const keys=[entry.chatKey,"chat:expiring",conversationPolicyKey(chatId),"media:cleanup"]
        const mutate=(mode:string,raw="",job="",url="")=>db.eval(atomicExpireLegacy,[...keys,legacyMediaStateKey(url)],[indexRaw,String(now),String(now+RETRY_MS),mode,raw,entry.messageId,job])
        const probe=Number(await mutate("probe"))
        if(probe!==1){if(probe===-1)deferred++;continue}

        let currentRaw = entry.raw
        let parsed = parseMessage(currentRaw)
        if (!parsed || parsed.message.id !== entry.messageId) {
          await db.zrem("chat:expiring", indexRaw)
          continue
        }

        // Message edits/reactions can replace the serialized sorted-set member.
        // Reconcile by stable message ID before deciding whether it still expires.
        const stillPresent = await db.zscore(entry.chatKey, currentRaw)
        if (stillPresent === null) {
          const rows = await db.zrange(entry.chatKey, 0, -1) as unknown[]
          const current = rows.map(parseMessage).find(item => item?.message.id === entry.messageId) || null
          if (!current) {
            await db.zrem("chat:expiring", indexRaw)
            continue
          }
          if (typeof current.message.expiresAt !== "number") {
            await db.zrem("chat:expiring", indexRaw)
            continue
          }
          if (current.message.expiresAt > now) {
            const nextEntry: ExpiryEntry = { chatKey: entry.chatKey, messageId: entry.messageId, raw: current.raw }
            const pipeline = db.pipeline()
            pipeline.zrem("chat:expiring", indexRaw)
            pipeline.zadd("chat:expiring", { score: current.message.expiresAt, member: JSON.stringify(nextEntry) })
            await pipeline.exec()
            continue
          }
          currentRaw = current.raw
          parsed = current
        }

        if (typeof parsed.message.expiresAt !== "number" || parsed.message.expiresAt > now) {
          await db.zrem("chat:expiring", indexRaw)
          continue
        }

        const job=isLegacyBlobUrl(parsed.message.mediaUrl)?JSON.stringify({url:parsed.message.mediaUrl,chatKey:entry.chatKey,queuedAt:now}):""
        const result=Number(await mutate("expire",currentRaw,job,parsed.message.mediaUrl || ""))
        if(result===1){deleted++;if(job)queuedMedia++}
        else if(result<0)deferred++
      }

      hasMore = due.length === 100
      if (!hasMore) break
    }

    return Response.json({ success: true, inspected, deleted, blobFailures: 0, deferred, queuedMedia, hasMore, batches, ranAt: now })
  } catch (error) {
    console.error("[cron/cleanup-expired-messages] Cleanup failed")
    return Response.json({ message: "Cleanup failed" }, { status: 500 })
  }
}
