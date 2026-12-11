import { authOptions } from "@/lib/auth"
import { hasCurrentChatAccess } from "@/lib/chat-access"
import { conversationPolicyKey, PLAINTEXT_POLICY_ERROR } from "@/lib/e2ee/conversation-policy"
import { parseLegacyUploadScope } from "@/lib/e2ee/legacy-upload-contract"
import { isLegacyBlobUrl, legacyMediaStateKey, legacyMediaOwnerBinding } from "@/lib/legacy-media-state"
import { db } from "@/lib/db"
import { rateLimit } from "@/lib/ratelimit"
import { handleUpload } from "@vercel/blob/client"
import { getServerSession } from "next-auth"

export const runtime = "nodejs"

const MAX_UPLOAD_SIZE = 30 * 1024 * 1024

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
                if (!(await hasCurrentChatAccess(db, chatId, session.user.id))) throw new Error("UPLOAD_FORBIDDEN")
                if (await db.exists(conversationPolicyKey(chatId))) throw new Error("UPLOAD_POLICY_BLOCKED")

                // Limit token creation per authenticated user to stop upload
                // endpoint abuse before a Blob token is minted.
                const quota = await rateLimit(session.user.id, "blob_upload", { limit: 10, windowSeconds: 60 * 60 })
                if (!quota.success) throw new Error("UPLOAD_RATE_LIMITED")

                // Recheck after the asynchronous quota operation. A token
                // already issued before reservation cannot be revoked here.
                if (!(await hasCurrentChatAccess(db, chatId, session.user.id))) throw new Error("UPLOAD_FORBIDDEN")
                if (await db.exists(conversationPolicyKey(chatId))) throw new Error("UPLOAD_POLICY_BLOCKED")
                return {
                    allowedContentTypes: ALLOWED_CONTENT_TYPES,
                    maximumSizeInBytes: MAX_UPLOAD_SIZE,
                    addRandomSuffix: true,
                    tokenPayload: JSON.stringify({ userId: session.user.id, chatId, purpose: "legacy-chat-attachment-v1" })
                }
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
        const status = message === "Unauthorized" ? 401 : message === "UPLOAD_FORBIDDEN" ? 403 : message === "UPLOAD_POLICY_BLOCKED" ? 409 : message === "UPLOAD_RATE_LIMITED" ? 429 : 400
        const safeMessage = message === "UPLOAD_POLICY_BLOCKED" ? PLAINTEXT_POLICY_ERROR : message === "UPLOAD_SCOPE_REQUIRED" ? "Conversation required. Refresh the application and retry." : message === "UPLOAD_FORBIDDEN" ? "Forbidden" : message === "Unauthorized" ? "Unauthorized" : message === "UPLOAD_RATE_LIMITED" ? "Upload limit reached." : "Unable to initialize upload. Check the file format and size."
        return Response.json({ error: safeMessage }, { status, headers: { "Cache-Control": "private, no-store" } })
    }
}
