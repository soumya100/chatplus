import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { rateLimit } from "@/lib/ratelimit"
import { deviceRegistryOrigin } from "@/lib/e2ee/device-policy"
import { deviceEventRequestSchema } from "@/lib/e2ee/device-event-contract"
import { processDeviceEvent } from "@/lib/e2ee/device-event-store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } })

async function readRequest(req: Request) {
  if (!req.body || req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") throw new Error("Invalid request")
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 24576) { await reader.cancel(); throw new Error("Request too large") }
      chunks.push(value)
    }
    return deviceEventRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")))
  } finally { reader.releaseLock() }
}

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id || session.user.mfaPending) return json({ message: "Unauthorized" }, 401)
    const origin = deviceRegistryOrigin()
    if (!origin || process.env.E2EE_KEY_DISTRIBUTION_ENABLED !== "true" ||
        process.env.E2EE_DEVICE_EVENTS_ENABLED !== "true" || req.headers.get("origin") !== origin ||
        !Number.isSafeInteger(session.user.authVersion) || Number(session.user.authVersion) < 0) return json({ message: "Device events unavailable." }, 403)
    if (!(await rateLimit(session.user.id, "e2ee-device-events", { limit: 60, windowSeconds: 60 })).success) return json({ message: "Too many requests." }, 429)
    const body = await readRequest(req).catch(() => null)
    if (!body) return json({ message: "Invalid signed encrypted device event request." }, 400)
    if(body.directPreparationId&&(process.env.E2EE_CONSENT_ENABLED!=="true"||process.env.E2EE_EXPERIMENTAL_MESSAGES_ENABLED!=="true"))return json({message:"Direct room preparation unavailable."},403)
    if(body.directActivationId&&process.env.E2EE_DIRECT_CIPHERTEXT_PILOT_ENABLED!=="true")return json({message:"Active direct key transport unavailable."},403)
    const result = await processDeviceEvent(session.user.id, session.user.authVersion!, origin, body)
    if (result.status === -1) return json({ message: "Signed request already used." }, 409)
    if (result.status === -2) return json({ message: "Event identity conflict." }, 409)
    if (result.status === -3) return json({ message: "Event unavailable or expired." }, 404)
    if (result.status === -4) return json({ message: "Device inbox limit reached." }, 429)
    if (result.status !== 1) return json({ message: "Device event request denied." }, 403)
    return json(result.body, body.action === "send" ? 202 : 200)
  } catch { return json({ message: "Device event transport unavailable." }, 503) }
}
