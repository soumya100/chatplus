import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { rateLimit } from "@/lib/ratelimit"
import { deviceRegistryOrigin, deviceRequestSchema, recentDeviceSession } from "@/lib/e2ee/device-policy"
import { canEnrollDevice, productionScope } from "@/lib/e2ee/staging-cutover-policy"
import { issueDeviceChallenge, listRegisteredDevices, registerDevice, revokeDevice } from "@/lib/e2ee/device-store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } })

async function readRequest(req: Request) {
  if (!req.headers.get("content-type")?.toLowerCase().startsWith("application/json") || !req.body) throw new Error("Invalid request")
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 4096) { await reader.cancel(); throw new Error("Request too large") }
      chunks.push(value)
    }
    return deviceRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")))
  } finally { reader.releaseLock() }
}

export async function GET() {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id || session.user.mfaPending) return json({ message: "Unauthorized" }, 401)
    const origin = deviceRegistryOrigin()
    if (!origin) return json({ enabled: false, devices: [] })
    // Enrollment, bilateral verification and the first direct chat refresh
    // all recheck revocation. Allow this burst without caching trust or
    // increasing the sustained budget of 30 directory reads per minute.
    if (!(await rateLimit(session.user.id, "e2ee-device-list", { limit: 60, windowSeconds: 120 })).success) return json({ message: "Too many requests." }, 429)
    const enrollmentEnabled = canEnrollDevice(origin, session.user.id)
    const devices = await listRegisteredDevices(session.user.id)
    // Keep registered devices readable and revocable after a release change.
    if (!enrollmentEnabled && devices.length === 0) return json({ enabled: false, devices: [] })
    return json({ enabled: true, enrollmentEnabled, testRoomsEnabled: !productionScope(origin), accountId: session.user.id, authVersion: session.user.authVersion, authenticatedAt: session.user.authenticatedAt, keyDistributionEnabled: process.env.E2EE_KEY_DISTRIBUTION_ENABLED === "true", deviceEventsEnabled: process.env.E2EE_KEY_DISTRIBUTION_ENABLED === "true" && process.env.E2EE_DEVICE_EVENTS_ENABLED === "true", sasEnabled: process.env.E2EE_KEY_DISTRIBUTION_ENABLED === "true" && process.env.E2EE_SAS_ENABLED === "true", consentEnabled: process.env.E2EE_KEY_DISTRIBUTION_ENABLED === "true" && process.env.E2EE_DEVICE_EVENTS_ENABLED === "true" && process.env.E2EE_EXPERIMENTAL_MESSAGES_ENABLED === "true" && process.env.E2EE_CONSENT_ENABLED === "true", experimentalMessagesEnabled: process.env.E2EE_KEY_DISTRIBUTION_ENABLED === "true" && process.env.E2EE_DEVICE_EVENTS_ENABLED === "true" && process.env.E2EE_EXPERIMENTAL_MESSAGES_ENABLED === "true", devices, encryptionActive: false })
  } catch { return json({ message: "Device registry unavailable." }, 503) }
}

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id || session.user.mfaPending) return json({ message: "Unauthorized" }, 401)
    const origin = deviceRegistryOrigin()
    if (!origin) return json({ message: "Device registry is disabled." }, 403)
    if (req.headers.get("origin") !== origin || !recentDeviceSession(session.user)) return json({ message: "Sign in again from the trusted origin." }, 403)
    const userId = session.user.id
    const authVersion = session.user.authVersion!
    if (!(await rateLimit(userId, "e2ee-device-mutation", { limit: 20, windowSeconds: 900 })).success) return json({ message: "Too many requests." }, 429)
    const body = await readRequest(req).catch(() => null)
    if (!body) return json({ message: "Invalid request." }, 400)
    if (body.action !== "revoke" && !canEnrollDevice(origin, userId)) return json({ message: "Device enrollment unavailable." }, 403)
    if (body.action === "challenge") return json(await issueDeviceChallenge(userId, authVersion, origin, body.device), 201)
    if (body.action === "register") {
      const result = await registerDevice(userId, authVersion, origin, body.challengeId, body.signature)
      if (result === 1) return json({ success: true, trust: "unverified", encryptionActive: false }, 201)
      return result < 0 ? json({ message: "Device identity already registered or registry limit reached." }, 409) : json({ message: "Invalid or expired device proof." }, 403)
    }
    return await revokeDevice(userId, authVersion, body.deviceId) ? json({ success: true }) : json({ message: "Device not found or session changed." }, 404)
  } catch { return json({ message: "Device registry unavailable." }, 503) }
}
