import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { rateLimit } from "@/lib/ratelimit"
import { deviceRegistryOrigin, recentDeviceSession, deviceIdSchema } from "@/lib/e2ee/device-policy"
import { initialKeyUploadSchema, refillRequestSchema } from "@/lib/e2ee/prekey-policy"
import { publishInitialKeys, readPrekeyCount, replenishKeys } from "@/lib/e2ee/prekey-store"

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
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown
  } finally { reader.releaseLock() }
}

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id || session.user.mfaPending) return json({ message: "Unauthorized" }, 401)
    const origin = deviceRegistryOrigin()
    if (!origin || req.headers.get("origin") !== origin || !recentDeviceSession(session.user)) return json({ message: "Sign in again from the trusted origin." }, 403)
    if (!(await rateLimit(session.user.id, "e2ee-initial-keys", { limit: 10, windowSeconds: 900 })).success) return json({ message: "Too many requests." }, 429)
    const raw = await readUpload(req).catch(() => null)
    const initial = initialKeyUploadSchema.safeParse(raw)
    const refill = refillRequestSchema.safeParse(raw)
    if (!initial.success && !refill.success) return json({ message: "Invalid public key upload." }, 400)
    if (refill.success && process.env.E2EE_KEY_DISTRIBUTION_ENABLED !== "true") return json({ message: "Key replenishment is disabled." }, 403)
    const result = initial.success ? await publishInitialKeys(session.user.id, session.user.authVersion!, origin, initial.data) :
      refill.success ? await replenishKeys(session.user.id, session.user.authVersion!, origin, refill.data.deviceId, refill.data.upload) : 0
    if (result === 0) return json({ message: "Device identity or key signatures rejected." }, 403)
    if (result === -3) return json({ message: "Publish initial device keys first." }, 409)
    if (result === -2) return json({ message: "Public key pool limit reached. Device recovery or rotation is required." }, 409)
    if (result < 0) return json({ message: "Conflicting or reused public key identity." }, 409)
    return json({ one_time_key_counts: { signed_curve25519: result - 1 }, encryptionActive: false })
  } catch { return json({ message: "Public key publication unavailable." }, 503) }
}


export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id || session.user.mfaPending) return json({ message: "Unauthorized" }, 401)
    if (!deviceRegistryOrigin() || process.env.E2EE_KEY_DISTRIBUTION_ENABLED !== "true" ||
        !Number.isSafeInteger(session.user.authVersion) || Number(session.user.authVersion) < 0) return json({ message: "Key status unavailable." }, 403)
    if (!(await rateLimit(session.user.id, "e2ee-key-status", { limit: 30, windowSeconds: 60 })).success) return json({ message: "Too many requests." }, 429)
    const device = deviceIdSchema.safeParse(new URL(req.url).searchParams.get("deviceId"))
    if (!device.success) return json({ message: "Invalid device identity." }, 400)
    const result = await readPrekeyCount(session.user.id, session.user.authVersion!, device.data)
    if (result === -3) return json({ published: false, one_time_key_counts: { signed_curve25519: 0 }, encryptionActive: false })
    if (result <= 0) return json({ message: "Device key status denied." }, 403)
    return json({ published: true, one_time_key_counts: { signed_curve25519: result - 1 }, encryptionActive: false })
  } catch { return json({ message: "Public key status unavailable." }, 503) }
}
