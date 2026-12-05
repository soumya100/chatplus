import { createHash } from "node:crypto"
import { isIP } from "node:net"
import { rateLimit } from "@/lib/ratelimit"
import { requirePasskeyOrigin, passkeyPolicy } from "@/lib/passkey-policy"
import { authenticationOptions, authenticatePasskey } from "@/lib/passkey-webauthn"
import type { AuthenticationResponseJSON } from "@simplewebauthn/server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } })

export async function GET() {
  try { passkeyPolicy(); return json({ enabled: true }) }
  catch { return json({ enabled: false }) }
}

export async function POST(req: Request) {
  try {
    requirePasskeyOrigin(req)
    const forwarded = req.headers.get(process.env.VERCEL === "1" ? "x-vercel-forwarded-for" : "x-forwarded-for")
    const candidate = forwarded?.split(",")[0].trim() || ""
    const ip = isIP(candidate) ? candidate : "unknown"
    const key = createHash("sha256").update(ip).digest("hex")
    if (!(await rateLimit(key, "passkey-login", { limit: 30, windowSeconds: 900 })).success) return json({ message: "Too many attempts." }, 429)
    const raw = await req.text()
    if (Buffer.byteLength(raw) > 32768) return json({ message: "Invalid request." }, 400)
    const body = JSON.parse(raw)
    if (body?.action === "options") return json(await authenticationOptions())
    if (body?.action === "verify" && typeof body.response?.id === "string") {
      return json(await authenticatePasskey(body.challengeId, body.response as AuthenticationResponseJSON))
    }
    return json({ message: "Invalid request." }, 400)
  } catch {
    return json({ message: "Passkey sign-in could not be completed." }, 400)
  }
}
