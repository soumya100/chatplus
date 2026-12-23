import { packedPath, gzipMime } from "@/lib/attachment-compression"
import { authOptions } from "@/lib/auth"
import { hasCurrentChatAccess, getDirectChatAuthorization, getGroupMutationAuthorization } from "@/lib/chat-access"
import { conversationPolicyKey, legacyUploadWatermarkKey, PLAINTEXT_POLICY_ERROR } from "@/lib/e2ee/conversation-policy"
import { parseLegacyUploadScope } from "@/lib/e2ee/legacy-upload-contract"
import { isLegacyBlobUrl, legacyMediaStateKey, legacyMediaOwnerBinding } from "@/lib/legacy-media-state"
import { db } from "@/lib/db"
import { rateLimit } from "@/lib/ratelimit"
import { handleUpload } from "@vercel/blob/client"
import { getServerSession } from "next-auth"

export const runtime = "nodejs"

const MAX_UPLOAD_SIZE = 30 * 1024 * 1024
// Preserve the provider's existing one-hour default, but explicitly bind it
// to the durable watermark before the SDK can issue a token.
const atomicReserveLegacyUpload = `
-- chatplus-legacy-upload-window-v1
if redis.call("EXISTS",KEYS[1])==1 then return -1 end
local actor,mode,peer,epoch,email=ARGV[1],ARGV[2],ARGV[3],ARGV[4],ARGV[5]
local function account(key,id)
  local ok,a=pcall(cjson.decode,redis.call("GET",key) or "")
  if not ok or type(a)~="table" or a.id~=id or (a.suspendedAt~=nil and a.suspendedAt~=cjson.null) then return nil end
  return a
end
if mode=="direct" then
  if #KEYS~=7 or actor==peer or redis.call("SISMEMBER",KEYS[3],peer)~=1 or redis.call("SISMEMBER",KEYS[4],actor)~=1 or (redis.call("GET",KEYS[5]) or "")~=epoch or not account(KEYS[6],actor) or not account(KEYS[7],peer) then return -3 end
elseif mode=="member" or mode=="moderator" then
  if #KEYS~=5 then return -3 end
  local ok,g=pcall(cjson.decode,redis.call("GET",KEYS[3]) or "")
  local a=account(KEYS[5],actor)
  if not ok or type(g)~="table" or g.id~=peer or not a then return -3 end
  local generation=g.membershipGeneration
  if generation==nil then generation=0 end
  if type(generation)~="number" or generation<0 or generation>9007199254740991 or generation%1~=0 or generation~=tonumber(epoch) then return -3 end
  if mode=="member" then
    if redis.call("SISMEMBER",KEYS[4],actor)~=1 then return -3 end
  elseif not email or email=="" or a.email~=email then return -3 end
else return -3 end
local raw=redis.call("GET",KEYS[2])
local prior=raw and tonumber(raw) or 0
if raw and (not string.match(raw,"^%d+$") or not prior or prior<0 or prior>9007199254740991) then return -2 end
local time=redis.call("TIME")
local deadline=tonumber(time[1])*1000+math.floor(tonumber(time[2])/1000)+3600000
if deadline>prior then redis.call("SET",KEYS[2],string.format("%.0f",deadline)) end
-- Durable evidence of issuance: expiry alone cannot prove provider quiescence.
-- Never clear this marker from a completion callback: tokens may be reused.
redis.call("SET",KEYS[2]..":issued","1")
return deadline
`

// A verified provider callback may arrive after message persistence. Never
// recreate an orphan marker for an attachment already claimed or deleting.
const atomicRegisterOrphan = `
-- chatplus-legacy-orphan-register-v1
local state=redis.call("GET",KEYS[2])
local owner=redis.call("GET",KEYS[2]..":owner")
if ARGV[3] and owner and owner~=ARGV[3] then return -1 end
if state and state~="attached" then return 0 end
if ARGV[3] and not owner then redis.call("SET",KEYS[2]..":owner",ARGV[3]) end
if state then return 0 end
redis.call("ZADD",KEYS[1],"NX",ARGV[2],ARGV[1])
return 1
`

// Exact MIME allow-list. Wildcards like "image/*" are deliberately avoided:
// an image/* entry also admits image/svg+xml, and SVG served inline executes
// script (stored XSS). Every entry below renders as inert raster media.
const ALLOWED_CONTENT_TYPES = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "video/*",
    "audio/*",
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "text/plain",
    "application/zip",
    "application/x-zip-compressed"
]

// Defence in depth: browser-active documents are rejected even if a future
// edit accidentally re-introduces a permissive wildcard above.
const FORBIDDEN_CONTENT_TYPES = new Set([
    "image/svg+xml",
    "text/html",
    "application/xhtml+xml"
])

function assertAllowedContentType(candidate: unknown): void {
    const type = String(candidate ?? "").split(";")[0].trim().toLowerCase()
    if (type && FORBIDDEN_CONTENT_TYPES.has(type)) {
        throw new Error("This file format is not allowed. Browser-executable document types (SVG/HTML/XHTML) are rejected.")
    }
}

export async function POST(request: Request) {
    try {
        const body = await request.json()

        // The Vercel Blob client sends the file's content type when requesting
        // the upload token and when reporting the completed upload. Both
        // checkpoints are screened so a browser-active document can never
        // obtain a token or be confirmed into storage.
        assertAllowedContentType(body?.payload?.contentType)
        if (body?.type === "blob.upload-completed" && Array.isArray(body?.payload?.files)) {
            for (const file of body.payload.files) assertAllowedContentType(file?.contentType)
        }

        const jsonResponse = await handleUpload({
            body,
            request,
            onBeforeGenerateToken: async (_pathname, clientPayload) => {
                const session = await getServerSession(authOptions)

                if (!session?.user?.id || session.user.mfaPending) {
                    throw new Error("Unauthorized")
                }

                const { chatId } = parseLegacyUploadScope(clientPayload)
                const packed = packedPath(_pathname, MAX_UPLOAD_SIZE)
                if (packed && !ALLOWED_CONTENT_TYPES.includes(packed.type) && !/^(audio|video)\//.test(packed.type)) {
                    throw new Error("Unsupported original content type")
                }
                if (!(await hasCurrentChatAccess(db, chatId, session.user.id))) throw new Error("UPLOAD_FORBIDDEN")
                if (await db.exists(conversationPolicyKey(chatId))) throw new Error("UPLOAD_POLICY_BLOCKED")

                const actor=session.user.id
                const direct=chatId.startsWith("group--")?null:await getDirectChatAuthorization(db,chatId,actor)
                const group=chatId.startsWith("group--")?await getGroupMutationAuthorization(db,chatId,actor,true):null
                if(!direct&&!group)throw new Error("UPLOAD_FORBIDDEN")
                // Limit token creation per authenticated user to stop upload
                // endpoint abuse before a Blob token is minted.
                const quota = await rateLimit(session.user.id, "blob_upload", { limit: 10, windowSeconds: 60 * 60 })
                if (!quota.success) throw new Error("UPLOAD_RATE_LIMITED")

                // Recheck after the asynchronous quota operation. A token
                // already issued before reservation cannot be revoked here.
                if (!(await hasCurrentChatAccess(db, chatId, session.user.id))) throw new Error("UPLOAD_FORBIDDEN")
                if (await db.exists(conversationPolicyKey(chatId))) throw new Error("UPLOAD_POLICY_BLOCKED")
                const accessKeys=direct?.keys||group!.keys
                const args=direct?[actor,"direct",direct.peer,direct.generation,""]:[actor,group!.mode,group!.groupId,String(group!.generation),group!.moderatorEmail]
                const validUntil=Number(await db.eval(atomicReserveLegacyUpload,[conversationPolicyKey(chatId),legacyUploadWatermarkKey(chatId),...accessKeys],args))
                if(validUntil===-1)throw new Error("UPLOAD_POLICY_BLOCKED")
                if(validUntil===-3)throw new Error("UPLOAD_FORBIDDEN")
                if(!Number.isSafeInteger(validUntil)||validUntil<=Date.now())throw new Error("UPLOAD_WINDOW_UNAVAILABLE")
                const token = {
                    validUntil,
                    allowedContentTypes: ALLOWED_CONTENT_TYPES,
                    maximumSizeInBytes: MAX_UPLOAD_SIZE,
                    addRandomSuffix: true,
                    tokenPayload: JSON.stringify({ userId: session.user.id, chatId, purpose: "legacy-chat-attachment-v1" })
                }
                return packed ? { ...token, allowedContentTypes: [gzipMime] } : token
            },
            onUploadCompleted: async ({blob,tokenPayload}) => {
                let metadata
                try { metadata=JSON.parse(tokenPayload||"{}") } catch { throw Error("Invalid upload completion metadata") }
                if(metadata.purpose!=="legacy-chat-attachment-v1"||typeof metadata.userId!=="string"||!metadata.userId)throw Error("Invalid upload completion metadata")
                parseLegacyUploadScope(JSON.stringify({version:1,chatId:metadata.chatId}))
                if(!isLegacyBlobUrl(blob.url))throw Error("Invalid legacy upload URL")
                const result=Number(await db.eval(atomicRegisterOrphan,["media:orphans",legacyMediaStateKey(blob.url)],[blob.url,String(Date.now()),legacyMediaOwnerBinding(metadata.userId,conversationPolicyKey(metadata.chatId))]))
                if(result===-1)throw Error("Conflicting upload completion metadata")
            }
        })

        return Response.json(jsonResponse)
    } catch (error) {
        const message = error instanceof Error ? error.message : "Unable to initialize upload"
        const status = message === "Unauthorized" ? 401 : message === "UPLOAD_FORBIDDEN" ? 403 : message === "UPLOAD_POLICY_BLOCKED" ? 409 : message === "UPLOAD_RATE_LIMITED" ? 429 : message === "UPLOAD_WINDOW_UNAVAILABLE" ? 503 : 400
        const safeMessage = message === "UPLOAD_POLICY_BLOCKED" ? PLAINTEXT_POLICY_ERROR : message === "UPLOAD_SCOPE_REQUIRED" ? "Conversation required. Refresh the application and retry." : message === "UPLOAD_FORBIDDEN" ? "Forbidden" : message === "Unauthorized" ? "Unauthorized" : message === "UPLOAD_RATE_LIMITED" ? "Upload limit reached." : message === "UPLOAD_WINDOW_UNAVAILABLE" ? "Upload temporarily unavailable." : "Unable to initialize upload. Check the file format and size."
        return Response.json({ error: safeMessage }, { status, headers: { "Cache-Control": "private, no-store" } })
    }
}
