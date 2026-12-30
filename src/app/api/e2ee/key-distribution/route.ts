import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { rateLimit } from "@/lib/ratelimit"
import { deviceRegistryOrigin } from "@/lib/e2ee/device-policy"
import { distributionRequestSchema } from "@/lib/e2ee/distribution-policy"
import { distributeKeys } from "@/lib/e2ee/distribution-store"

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
      if (size > 4096) { await reader.cancel(); throw new Error("Request too large") }
      chunks.push(value)
    }
    return distributionRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")))
  } finally { reader.releaseLock() }
}

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id || session.user.mfaPending) return json({ message: "Unauthorized" }, 401)
    const origin = deviceRegistryOrigin()
    if (!origin || process.env.E2EE_KEY_DISTRIBUTION_ENABLED !== "true" || req.headers.get("origin") !== origin ||
        !Number.isSafeInteger(session.user.authVersion) || Number(session.user.authVersion) < 0) return json({ message: "Key distribution unavailable." }, 403)
    // Both peers recheck trust during enrollment, first delivery and reload.
    // Keep a shared 30/min sustained budget, including malformed requests.
    if (!(await rateLimit(session.user.id, "e2ee-key-distribution", { limit: 60, windowSeconds: 120 })).success) return json({ message: "Too many requests." }, 429)
    const body = await readRequest(req).catch(() => null)
    if (!body) return json({ message: "Invalid signed key request." }, 400)
    // A lookup burst must never increase the per-minute one-time key claim allowance.
    if (body.action === "claim" && !(await rateLimit(session.user.id, "e2ee-key-claim", { limit: 30, windowSeconds: 60 })).success) {
      return json({ message: "Too many requests." }, 429)
    }
    const result = await distributeKeys(session.user.id, session.user.authVersion!, origin, body)
    if (result.status === -1) return json({ message: "Signed request already used." }, 409)
    if (result.status !== 1) return json({ message: "Key request denied." }, 403)
    return json(result.body)
  } catch { return json({ message: "Key distribution unavailable." }, 503) }
}
