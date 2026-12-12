import { db } from "@/lib/db"
import { del } from "@vercel/blob"
import { isCommunityEncryptedBlobUrl } from "@/lib/community-attachment"
import { isLegacyBlobUrl, legacyMediaStateKey, legacyChatIdFromMessageKey, LEGACY_MEDIA_INDEX_MARKER } from "@/lib/legacy-media-state"
import { conversationPolicyKey } from "@/lib/e2ee/conversation-policy"
import { processLegacyCleanupJob } from "@/lib/legacy-media-cleanup"
import { processRetiredGroups } from "@/lib/retired-group-cleanup"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const BATCH_SIZE = 50
const ORPHAN_GRACE_MS = 7 * 24 * 60 * 60 * 1000

// Claim before the external deletion. An attachment write and this claim
// serialize in Redis; after a claim, no new message may attach that URL.
const atomicClaimOrphan = `
-- chatplus-legacy-orphan-claim-v1
local score=redis.call("ZSCORE",KEYS[1],ARGV[1])
if not score or tonumber(score)>tonumber(ARGV[2]) then return 0 end
if redis.call("GET",KEYS[3])~="verified-v1" then return -1 end
local state=redis.call("GET",KEYS[2])
if state=="attached" or state=="deleted" or redis.call("SCARD",KEYS[2]..":refs")>0 then
  redis.call("ZREM",KEYS[1],ARGV[1])
  return 0
end
if state and state~="deleting" then return 0 end
redis.call("SET",KEYS[2],"deleting")
return 1
`
const atomicFinishOrphan = `
-- chatplus-legacy-orphan-finish-v1
if redis.call("GET",KEYS[2])~="deleting" then return 0 end
redis.call("SET",KEYS[2],"deleted")
redis.call("ZREM",KEYS[1],ARGV[1])
return 1
`

/** Vercel Cron invokes this endpoint daily; failed jobs remain in Redis. */
export async function GET(request: Request) {
    const secret = process.env.CRON_SECRET
    if (!secret) return Response.json({ error: "Cleanup job is not configured" }, { status: 503 })
    if (request.headers.get("authorization") !== `Bearer ${secret}`) {
        return new Response("Unauthorized", { status: 401 })
    }

    const retired=await processRetiredGroups()
    let deleted = 0
    let failed = 0
    let deferred = 0
    const cleanupRows = await db.zrange("media:cleanup", "-inf", Date.now(), {byScore:true,offset:0,count:BATCH_SIZE}) as unknown[]
    for (const raw of cleanupRows) {
        const serialized = typeof raw === "string" ? raw : JSON.stringify(raw)
        try {
            const record = JSON.parse(serialized) as { url?: unknown; chatKey?: unknown }
            if (!isLegacyBlobUrl(record.url)) {
                await db.zrem("media:cleanup", serialized)
                continue
            }
            let policyKey:string|undefined
            if (record.chatKey !== undefined) {
                const chatId=legacyChatIdFromMessageKey(record.chatKey)
                if(!chatId){await db.zrem("media:cleanup",serialized);continue}
                policyKey=conversationPolicyKey(chatId)
            }
            const result=await processLegacyCleanupJob(serialized,record.url,policyKey)
            if(result==="deleted")deleted++
            else if(result==="deferred")deferred++
        } catch (error) {
            failed += 1
            console.error("[media-cleanup] Deferred deletion job retained")
        }
    }

    // Completed uploads that were abandoned in the composer are not attached
    // to a message. Message persistence removes their URL from this index in
    // the same Lua transaction that stores the message.
    const orphanRows = await db.zrange("media:orphans", 0, BATCH_SIZE - 1) as unknown[]
    const cutoff = Date.now() - ORPHAN_GRACE_MS
    for (const raw of orphanRows) {
        const url = typeof raw === "string" ? raw : String(raw)
        try {
            if (!isLegacyBlobUrl(url)) {
                await db.zrem("media:orphans", url)
                continue
            }
            const keys=["media:orphans",legacyMediaStateKey(url),LEGACY_MEDIA_INDEX_MARKER]
            const claim=Number(await db.eval(atomicClaimOrphan,keys,[url,String(cutoff)]))
            if(claim===-1)deferred++
            if(claim!==1)continue
            await del(url)
            await db.eval(atomicFinishOrphan,keys,[url])
            deleted += 1
        } catch (error) {
            failed += 1
            console.error("[media-cleanup] Abandoned upload retained for retry")
        }
    }

    // The attachment record expires separately; once due, delete only
    // encrypted community objects. Failed deletions remain queued.
    const expiredAttachments = await db.zrange("community:attachment-expiry", "-inf", Date.now(), { byScore: true, offset: 0, count: BATCH_SIZE }) as unknown[]
    for (const url of expiredAttachments) {
        try {
            if (isCommunityEncryptedBlobUrl(url)) {
                await del(url)
                deleted += 1
            }
            await db.zrem("community:attachment-expiry", String(url))
        } catch {
            failed += 1
            console.warn("[media-cleanup] Encrypted attachment deletion deferred")
        }
    }

    return Response.json({ deleted, failed, deferred, ...retired, pendingCleanup: await db.zcard("media:cleanup"), pendingOrphans: await db.zcard("media:orphans") })
}
