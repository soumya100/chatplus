import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { sendEmail, isEmailConfigured } from "@/lib/email"
import { rateLimit } from "@/lib/ratelimit"
import { passkeyPolicy, requirePasskeyOrigin, requireRecentPasskeySession } from "@/lib/passkey-policy"
import { registrationOptions, registerPasskey } from "@/lib/passkey-webauthn"
import { listPasskeys, modifyPasskey } from "@/lib/passkey-store"
import type { RegistrationResponseJSON } from "@simplewebauthn/server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } })

async function notify(email: string | null | undefined, action: "added" | "revoked" | "renamed") {
  if (!email || !isEmailConfigured()) return
  try {
    await sendEmail({
      to: email,
      subject: "ChatPlus security alert: passkey " + action,
      html: "<p>A passkey was " + action + " on your ChatPlus account.</p><p>If this was not you, review your account security settings immediately and contact support.</p>",
    })
  } catch {
    // A delivery failure must not reverse or misreport a completed security mutation.
    console.error("[passkeys] Security email delivery failed")
  }
}

export async function GET() {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id || session.user.mfaPending) return json({ message: "Unauthorized" }, 401)
    if (process.env.PASSKEYS_ENABLED !== "true") return json({ enabled: false, passkeys: [] })
    const policy = passkeyPolicy()
    const records = await listPasskeys(session.user.id, policy.origin)
    return json({ enabled: true, passkeys: records.map(({ id, name, createdAt, lastUsedAt }) => ({ id, name, createdAt, lastUsedAt })) })
  } catch { return json({ message: "Unable to load passkeys." }, 503) }
}

export async function POST(req: Request) {
  try {
    const policy = requirePasskeyOrigin(req)
    const session = await getServerSession(authOptions)
    if (!session?.user?.id || session.user.mfaPending) return json({ message: "Unauthorized" }, 401)
    let userId: string
    try { userId = requireRecentPasskeySession(session.user) }
    catch { return json({ message: "Sign in again before managing passkeys." }, 403) }
    if (!(await rateLimit(userId, "passkey-settings", { limit: 20, windowSeconds: 900 })).success) return json({ message: "Too many attempts." }, 429)
    const raw = await req.text()
    if (Buffer.byteLength(raw) > 65536) return json({ message: "Invalid request." }, 400)
    const body = JSON.parse(raw)
    const name = typeof body?.name === "string" ? body.name.trim() : ""
    if (body?.action === "options") return json(await registrationOptions(userId))
    if (body?.action === "verify" && name.length > 0 && name.length <= 64 && typeof body.response?.id === "string") {
      await registerPasskey(userId, body.challengeId, body.response as RegistrationResponseJSON, name)
      await notify(session.user.email, "added")
      return json({ success: true })
    }
    if (typeof body?.id === "string" && (body.action === "revoke" || (body.action === "rename" && name.length > 0 && name.length <= 64))) {
      const updated = await modifyPasskey(body.id, userId, policy.origin, body.action === "revoke" ? null : name)
      if (updated) await notify(session.user.email, body.action === "revoke" ? "revoked" : "renamed")
      return updated ? json({ success: true }) : json({ message: "Passkey not found." }, 404)
    }
    return json({ message: "Invalid request." }, 400)
  } catch { return json({ message: "Passkey operation failed." }, 400) }
}
