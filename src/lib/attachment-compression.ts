// Versioned URL paths survive forwarding and retries without changing the Blob
// URL used for authorization, orphan cleanup or reference counting.
const prefix = "cp-gzip-v1/"
export const gzipMime = "application/gzip"
export const chatLimit = 30 * 1024 * 1024

export function packedPath(path: string, limit: number) {
  const name = path.replace(/^\//, "")
  if (!name.startsWith(prefix)) return null
  const match = /^cp-gzip-v1\/([1-9]\d{0,7})\/([a-z]+)_([a-z0-9.+-]{1,100})\/[a-zA-Z0-9_-]+\.gz$/.exec(name)
  if (!match || Number(match[1]) > limit) throw new Error("Invalid compressed attachment")
  return { size: Number(match[1]), type: match[2] + "/" + match[3] }
}

export function packedUrl(src: string, limit: number) {
  if (!src.includes("/" + prefix)) return null
  const url = new URL(src)
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash ||
      !/^[a-z0-9-]+\.public\.blob\.vercel-storage\.com$/i.test(url.hostname)) {
    throw new Error("Invalid attachment host")
  }
  return packedPath(url.pathname, limit)
}

// Keep the original when gzip saves less than 5% or 1 KiB. Stop collecting
// output as soon as the compressed representation cannot meet that budget.
export async function smallerGzip(file: Blob): Promise<Blob | null> {
  // Build-time write switch. Never gate readers on this setting.
  if (process.env.NEXT_PUBLIC_ATTACHMENT_COMPRESSION === "off") return null
  if (file.size < 2048 || typeof CompressionStream === "undefined" ||
      typeof DecompressionStream === "undefined") return null
  const budget = file.size - Math.max(1024, Math.ceil(file.size / 20))
  try {
    const reader = file.stream().pipeThrough(new CompressionStream("gzip")).getReader()
    const parts: ArrayBuffer[] = []
    let size = 0
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) return new Blob(parts, { type: gzipMime })
        size += value.byteLength
        if (size > budget) {
          await reader.cancel()
          return null
        }
        parts.push(new Uint8Array(value).buffer)
      }
    } finally { reader.releaseLock() }
  } catch {
    // Compression is optional. Never lose an upload if the codec is unavailable.
    return null
  }
}

export async function prepareUpload(name: string, body: Blob) {
  const type = body.type.split(";")[0].trim().toLowerCase()
  const raw = { path: name, body }
  if (!/^[a-z]+\/[a-z0-9.+-]{1,100}$/.test(type)) return raw
  const smaller = await smallerGzip(body)
  if (!smaller) return raw
  return { path: prefix + body.size + "/" + type.replace("/", "_") + "/" + crypto.randomUUID() + ".gz", body: smaller }
}

// Bound both the network input and the inflated output, including when
// Content-Length is missing. Never return partial bytes on CRC/size failure.
export async function restoreGzip(stream: ReadableStream<Uint8Array>, expected: number, limit: number) {
  if (!Number.isSafeInteger(expected) || expected < 1 || expected > limit) throw new Error("Invalid attachment size")
  let received = 0
  const bounded = new TransformStream<Uint8Array, BufferSource>({
    transform(chunk, controller) {
      received += chunk.byteLength
      if (received >= expected) throw new Error("Invalid compressed size")
      controller.enqueue(chunk.buffer instanceof ArrayBuffer
        ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : new Uint8Array(chunk))
    },
  })
  const reader = stream.pipeThrough(bounded).pipeThrough(new DecompressionStream("gzip")).getReader()
  const output = new Uint8Array(expected)
  let offset = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (offset + value.byteLength > expected) {
        await reader.cancel().catch(() => {})
        throw new Error("Attachment exceeds declared size")
      }
      output.set(value, offset)
      offset += value.byteLength
    }
  } finally { reader.releaseLock() }
  if (offset !== expected) throw new Error("Incomplete attachment")
  return output
}
