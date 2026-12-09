import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { rateLimit } from "@/lib/ratelimit"
import { deviceRegistryOrigin, recentDeviceSession } from "@/lib/e2ee/device-policy"
import { initialKeyUploadSchema } from "@/lib/e2ee/prekey-policy"
import { publishInitialKeys } from "@/lib/e2ee/prekey-store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } })

async function readUpload(req: Request) {
  if (!req.body || req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") throw new Error("Invalid request")
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 65536) { await reader.cancel(); throw new Error("Request too large") }
      chunks.push(value)
    }
    return initialKeyUploadSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")))
  } finally { reader.releaseLock() }
}

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id || session.user.mfaPending) return json({ message: "Unauthorized" }, 401)
    const origin = deviceRegistryOrigin()
    if (!origin || req.headers.get("origin") !== origin || !recentDeviceSession(session.user)) return json({ message: "Sign in again from the trusted origin." }, 403)
    if (!(await rateLimit(session.user.id, "e2ee-initial-keys", { limit: 10, windowSeconds: 900 })).success) return json({ message: "Too many requests." }, 429)
    const bundle = await readUpload(req).catch(() => null)
    if (!bundle) return json({ message: "Invalid initial public key bundle." }, 400)
    const result = await publishInitialKeys(session.user.id, session.user.authVersion!, origin, bundle)
    if (result === 0) return json({ message: "Device identity or key signatures rejected." }, 403)
    if (result < 0) return json({ message: "Initial keys already published. Key replenishment is not supported yet." }, 409)
    return json({ one_time_key_counts: { signed_curve25519: Object.keys(bundle.one_time_keys).length }, encryptionActive: false })
  } catch { return json({ message: "Public key publication unavailable." }, 503) }
}
