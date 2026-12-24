import { prepareUpload } from "@/lib/attachment-compression"
import { upload } from "@vercel/blob/client"
import { legacyUploadScopeSchema } from "./e2ee/legacy-upload-contract"

export interface UploadedMediaResponse {
  url: string
  mediaType: "image" | "video" | "video-note" | "audio" | "file"
  fileName: string
  fileSize: number
  storedSize: number
}

/**
 * Upload media directly from the browser to persistent Vercel Blob storage.
 * The API route only authorizes the upload; file bytes never pass through
 * the Next.js serverless function.
 */
export async function uploadMedia(file: File, chatId: string): Promise<UploadedMediaResponse> {
  const scope = legacyUploadScopeSchema.parse({version:1,chatId})
  const maxUploadSize = 30 * 1024 * 1024
  if (file.size > maxUploadSize) {
    throw new Error('Media files cannot exceed 30MB. Please record a shorter video note.')
  }
  const mimeType = (file.type || '').split(';')[0].trim().toLowerCase()
  const extension = file.name.split('.').pop()?.toLowerCase() || ''
  const allowedDocumentExtensions = new Set(['pdf', 'doc', 'docx', 'txt', 'zip'])
  const allowedDocumentMimeTypes = new Set([
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'text/plain',
    'application/zip',
    'application/x-zip-compressed',
    'application/octet-stream',
  ])
  // Exact raster image types only: a bare image/ prefix would admit
  // image/svg+xml, which executes script when the blob URL is opened inline.
  const isSupportedMedia = /^(image\/(png|jpeg|gif|webp)|video\/|audio\/)/.test(mimeType)
  const isSupportedDocument =
    allowedDocumentExtensions.has(extension) &&
    (!mimeType || allowedDocumentMimeTypes.has(mimeType))
  if (!isSupportedMedia && !isSupportedDocument) {
    throw new Error('This file format is not supported. Supported files: images, videos, audio, PDF, DOC/DOCX, TXT and ZIP.')
  }

  const canonicalDocumentMimeTypes: Record<string, string> = {
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    txt: 'text/plain',
    zip: 'application/zip',
  }
  const uploadBody =
    isSupportedDocument && (!mimeType || mimeType === 'application/octet-stream')
      ? file.slice(0, file.size, canonicalDocumentMimeTypes[extension])
      : file

  const stored = await prepareUpload(file.name, uploadBody)
  const blob = await upload(stored.path, stored.body, {
    contentType: stored.body.type || undefined,
    access: "public",
    handleUploadUrl: "/api/upload",
    clientPayload: JSON.stringify(scope),
  })

  let mediaType: UploadedMediaResponse["mediaType"] = "file"

  // The MIME type decides the classification; the file extension is only a
  // fallback for browsers that sent no usable MIME type. Extensions such as
  // `.webm` and `.mp4` can carry either audio or video, so consulting them
  // first would misclassify e.g. an audio/webm voice note as video.
  if (mimeType.startsWith("image/")) {
    mediaType = "image"
  } else if (mimeType.startsWith("video/")) {
    mediaType = "video"
  } else if (mimeType.startsWith("audio/")) {
    mediaType = "audio"
  } else if (/^(png|jpe?g|gif|webp|avif)$/.test(extension)) {
    mediaType = "image"
  } else if (/^(mp4|mov|m4v|webm)$/.test(extension)) {
    mediaType = "video"
  } else if (/^(mp3|wav|ogg|webm|m4a|aac)$/.test(extension)) {
    mediaType = "audio"
  }

  return {
    url: blob.url,
    mediaType,
    fileName: file.name,
    fileSize: file.size,
    storedSize: stored.body.size,
  }
}

// Reuse only a completed upload still attached to this same unsent draft.
// Names, timestamps and sizes alone cannot establish that the bytes match.
export async function sameDraftFile(previous: File, next: File): Promise<boolean> {
  if (previous.name !== next.name || previous.type !== next.type || previous.size !== next.size) return false
  const chunk = 256 * 1024
  for (let start = 0; start < next.size; start += chunk) {
    const [a, b] = await Promise.all([
      previous.slice(start, start + chunk).arrayBuffer(),
      next.slice(start, start + chunk).arrayBuffer(),
    ])
    const bytes = new Uint8Array(b)
    if (new Uint8Array(a).some((byte, index) => byte !== bytes[index])) return false
  }
  return true
}
