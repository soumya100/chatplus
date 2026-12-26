import { prepareUpload } from "@/lib/attachment-compression"
import { upload } from "@vercel/blob/client"

export const AI_ATTACHMENT_MAX_FILE_SIZE = 15 * 1024 * 1024
export const AI_ATTACHMENT_MAX_TOTAL_SIZE = 30 * 1024 * 1024
export const AI_ATTACHMENT_MAX_FILES = 5

export type AIAttachmentKind = "image" | "pdf" | "spreadsheet" | "csv" | "document" | "text" | "generic"

export type AIAttachment = {
  id: string
  url: string
  fileName: string
  fileSize: number
  mimeType: string
  kind: AIAttachmentKind
}

const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  json: "application/json",
}

const SUPPORTED_MIME_TYPES = new Set(Object.values(MIME_BY_EXTENSION))

export function sanitizeAIFilename(value: string): string {
  const basename = value.split(/[\\/]/).pop() || "attachment"
  return basename.normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120) || "attachment"
}

export function classifyAIAttachment(mimeType: string, fileName: string): AIAttachmentKind {
  if (mimeType.startsWith("image/")) return "image"
  if (mimeType === "application/pdf") return "pdf"
  if (mimeType.includes("spreadsheet") || mimeType === "application/vnd.ms-excel") return "spreadsheet"
  if (mimeType === "text/csv" || mimeType === "application/csv") return "csv"
  if (mimeType.includes("wordprocessingml")) return "document"
  if (mimeType === "text/plain" || mimeType === "text/markdown" || mimeType === "application/json") return "text"
  const extension = fileName.split(".").pop()?.toLowerCase() || ""
  if (["png", "jpg", "jpeg", "gif", "webp"].includes(extension)) return "image"
  if (extension === "pdf") return "pdf"
  if (["xls", "xlsx"].includes(extension)) return "spreadsheet"
  if (extension === "csv") return "csv"
  if (extension === "docx") return "document"
  if (["txt", "md", "markdown", "json"].includes(extension)) return "text"
  return "generic"
}

export async function uploadAIAttachment(
  file: File,
  onProgress?: (percentage: number) => void,
): Promise<AIAttachment & { storedSize: number }> {
  if (file.size < 1) throw new Error("This file is empty.")
  if (file.size > AI_ATTACHMENT_MAX_FILE_SIZE) throw new Error("Each attachment must be 15 MiB or smaller.")

  const fileName = sanitizeAIFilename(file.name)
  const extension = fileName.split(".").pop()?.toLowerCase() || ""
  const browserMime = (file.type || "").split(";")[0].trim().toLowerCase()
  const mappedMime = MIME_BY_EXTENSION[extension]
  const mimeType = SUPPORTED_MIME_TYPES.has(browserMime)
    ? browserMime
    : mappedMime || "application/octet-stream"
  const uploadBody = file.type === mimeType ? file : file.slice(0, file.size, mimeType)

  // The vision provider reads raster images directly from the original URL.
  const kind = classifyAIAttachment(mimeType, fileName)
  const stored = kind === "image" ? { path: fileName, body: uploadBody } : await prepareUpload(fileName, uploadBody)
  const blob = await upload(stored.path, stored.body, {
    contentType: stored.body.type || undefined,
    access: "public",
    handleUploadUrl: "/api/ai/attachments/upload",
    clientPayload: JSON.stringify({ contentType: mimeType, fileName }),
    multipart: stored.body.size > 5 * 1024 * 1024,
    onUploadProgress: event => onProgress?.(Math.round(event.percentage)),
  })

  return {
    id: crypto.randomUUID(),
    url: blob.url,
    storedSize: stored.body.size,
    fileName,
    fileSize: file.size,
    mimeType,
    kind,
  }
}

// Only compare files in one unsent draft. Bound temporary memory even for
// large files and avoid persisting content fingerprints or reusing Blob URLs.
type DraftFile = { id: string; kind: AIAttachmentKind; sourceFile?: File }

export async function checkDraftFile(id: string, current: () => DraftFile[]) {
  const draft = current()
  const index = draft.findIndex(item => item.id === id)
  const file = draft[index]?.sourceFile
  if (!file) return "removed"
  const chunk = 256 * 1024
  for (const prior of draft.slice(0, index)) {
    const other = prior.sourceFile
    if (!other || other.size !== file.size || prior.kind !== draft[index].kind) continue
    let equal = true
    for (let start = 0; start < file.size; start += chunk) {
      if (!current().some(item => item.id === id)) return "removed"
      const [left, right] = await Promise.all([
        file.slice(start, start + chunk).arrayBuffer(),
        other.slice(start, start + chunk).arrayBuffer(),
      ])
      const bytes = new Uint8Array(right)
      if (new Uint8Array(left).some((byte, i) => byte !== bytes[i])) {
        equal = false
        break
      }
    }
    if (equal && current().some(item => item.id === prior.id && item.sourceFile === other)) return "duplicate"
  }
  return current().some(item => item.id === id) ? "ready" : "removed"
}
