import { smallerGzip, restoreGzip } from "@/lib/attachment-compression"
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import { put } from "@vercel/blob"

export const MAX_COMMUNITY_ATTACHMENT_BYTES = 3 * 1024 * 1024
export const COMMUNITY_ATTACHMENT_RETENTION_SECONDS = 90 * 86400
export type CommunityAttachment = { id: string; fileName: string; fileSize: number; digest: string }
export type StoredCommunityAttachment = CommunityAttachment & { gzipSize?: number; blobUrl: string; communityId: string; expiresAt: number }

export function attachmentKey(communityId: string, id: string) {
  return `community:${communityId}:attachment:${id}`
}

export function validateCommunityAttachment(name: string, bytes: Buffer) {
  if (!bytes.length || bytes.length > MAX_COMMUNITY_ATTACHMENT_BYTES) throw new Error("Attachment must be between 1 byte and 3 MiB")
  const fileName = name.split(/[\\/]/).pop()?.normalize("NFKC").replace(/[^a-zA-Z0-9._ -]/g, "_").replace(/^\.+/, "").slice(0, 120) || "attachment"
  const extension = fileName.split(".").pop()?.toLowerCase()
  let valid = false
  if (extension === "pdf") valid = bytes.subarray(0, 5).toString() === "%PDF-"
  if (extension === "png") valid = bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
  if (extension === "jpg" || extension === "jpeg") valid = bytes.subarray(0, 3).equals(Buffer.from([255,216,255]))
  if (extension === "txt") {
    try { const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); valid = !text.includes("\0") } catch { valid = false }
  }
  if (!valid) throw new Error("Unsupported or invalid attachment. Choose PDF, PNG, JPEG or UTF-8 TXT.")
  return { fileName, fileSize: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") }
}

function encryptionKey() {
  const raw = process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY || ""
  if (!/^[a-fA-F0-9]{64}$/.test(raw)) throw new Error("Community attachment encryption is not configured")
  return Buffer.from(raw, "hex")
}

export function encryptCommunityAttachment(bytes: Buffer, communityId: string, id: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv)
  cipher.setAAD(Buffer.from(JSON.stringify([communityId,id])))
  const encrypted = Buffer.concat([cipher.update(bytes),cipher.final()])
  return Buffer.concat([iv,cipher.getAuthTag(),encrypted])
}

export function decryptCommunityAttachment(bytes: Buffer, communityId: string, id: string) {
  if (bytes.length < 29 || bytes.length > MAX_COMMUNITY_ATTACHMENT_BYTES + 28) throw new Error("Invalid encrypted attachment")
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), bytes.subarray(0,12))
  decipher.setAAD(Buffer.from(JSON.stringify([communityId,id])))
  decipher.setAuthTag(bytes.subarray(12,28))
  return Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()])
}

export function isCommunityEncryptedBlobUrl(value: unknown): value is string {
  if (typeof value !== "string") return false
  try {
    const url = new URL(value)
    return url.protocol === "https:" && !url.username && !url.password && !url.port && !url.search && !url.hash
      && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.public\.blob\.vercel-storage\.com$/i.test(url.hostname)
      && url.pathname.startsWith("/community-encrypted/")
  } catch { return false }
}

export async function storeCommunityAttachment(communityId: string, id: string, bytes: Buffer, metadata: Omit<CommunityAttachment,"id">): Promise<StoredCommunityAttachment> {
  const compressed = await smallerGzip(new Blob([new Uint8Array(bytes)]))
  const payload = compressed ? Buffer.from(await compressed.arrayBuffer()) : bytes
  const encrypted = encryptCommunityAttachment(payload,communityId,id)
  const blob = await put(`community-encrypted/${id}.bin`,encrypted,{ access:"public", contentType:"application/octet-stream", addRandomSuffix:true })
  if (!isCommunityEncryptedBlobUrl(blob.url)) throw new Error("Unexpected attachment storage URL")
  return { ...metadata,...(compressed ? {gzipSize: payload.length} : {}),id,communityId,blobUrl:blob.url,expiresAt:Date.now()+COMMUNITY_ATTACHMENT_RETENTION_SECONDS*1000 }
}

export async function readCommunityAttachment(response: Response, stored: StoredCommunityAttachment) {
  const { fileSize, gzipSize, communityId, id } = stored
  const size = gzipSize ?? fileSize
  const length = Number(response.headers.get("content-length"))
  if (!Number.isSafeInteger(fileSize) || fileSize < 1 || fileSize > MAX_COMMUNITY_ATTACHMENT_BYTES ||
      !Number.isSafeInteger(size) || size < 1 || size > fileSize || length !== size + 28 || !response.body) {
    throw new Error("Invalid attachment length")
  }
  const encrypted = await readBoundedCommunityBody(response, length)
  if (encrypted.length !== length) throw new Error("Incomplete attachment")
  // Authenticate before expanding. Legacy records have no gzipSize.
  const payload = decryptCommunityAttachment(Buffer.from(encrypted), communityId, id)
  if (gzipSize === undefined) return payload
  const bytes = await restoreGzip(new Blob([new Uint8Array(payload)]).stream(), fileSize, MAX_COMMUNITY_ATTACHMENT_BYTES)
  if (createHash("sha256").update(bytes).digest("hex") !== stored.digest) throw new Error("Attachment digest mismatch")
  return Buffer.from(bytes)
}

export class CommunityBodyTooLarge extends Error {}

// Enforce actual streamed bytes as well as advertised Content-Length; do
// not allow a missing or false header to bypass the multipart limit.
export async function readBoundedCommunityBody(request: Request | Response, maxBytes: number): Promise<Uint8Array> {
  const advertised = request.headers.get("content-length")
  if (advertised !== null && (!/^\d+$/.test(advertised) || Number(advertised) > maxBytes)) throw new CommunityBodyTooLarge()
  const reader = request.body?.getReader()
  if (!reader) return new Uint8Array()
  const parts: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new CommunityBodyTooLarge()
      }
      parts.push(value)
    }
    const bytes = new Uint8Array(length)
    let offset = 0
    for (const part of parts) { bytes.set(part, offset); offset += part.byteLength }
    return bytes
  } finally { reader.releaseLock() }
}
