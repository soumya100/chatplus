import { db } from "@/lib/db"
import { fetchRedis } from "@/helpers/redis"
import { rateLimit } from "@/lib/ratelimit"
import { isEmailConfigured, sendEmail } from "@/lib/email"
import { createHash, randomBytes, randomInt } from "crypto"

export const runtime = "nodejs"
export const maxDuration = 20

const json = (body: unknown, status = 200) => Response.json(body, { status })
const genericMessage = "If an account matches that email, a sign-in code will be sent shortly."
const normalizeEmail = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : ""

export async function POST(req: Request) {
  let cooldownKey: string | null = null
  try {
    const body = await req.json().catch(() => null)
    const email = normalizeEmail(body?.email)
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 100) {
      return json({ message: "Enter a valid email address." }, 400)
    }

    const ip = (req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip") || "unknown").split(",")[0].trim()
    const emailKey = createHash("sha256").update(email).digest("hex")
    const [ipLimit, emailLimit] = await Promise.all([
      rateLimit(ip, "email-login-send", { limit: 5, windowSeconds: 3600 }),
      rateLimit(emailKey, "email-login-send", { limit: 3, windowSeconds: 900 }),
    ])
    if (!ipLimit.success || !emailLimit.success) return json({ message: genericMessage }, 200)

    const challengeToken = randomBytes(32).toString("hex")
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0")
    const userId = await fetchRedis("get", `user:email:${email}`) as string | null
    const rawUser = userId ? await db.get(`user:${userId}`) : null
    const user = typeof rawUser === "string" ? JSON.parse(rawUser) : rawUser
    const eligible = Boolean(user && user.id === userId && !user.suspendedAt)

    const codeHash = createHash("sha256")
      .update(`${email}:${eligible ? code : randomBytes(32).toString("hex")}:${process.env.NEXTAUTH_SECRET || ""}`)
      .digest("hex")
    const record = JSON.stringify({ hash: codeHash, challengeToken, attempts: 0, createdAt: Date.now() })

    cooldownKey = `login:otp-cooldown:${emailKey}`
    const cooldown = await db.set(cooldownKey, "1", { nx: true, ex: 60 })
    if (!cooldown) return json({ message: genericMessage }, 200)

    await db.set(`login:otp:${emailKey}`, record, { ex: 600 })

    if (eligible && isEmailConfigured()) {
      try {
        await sendEmail({
          to: email,
          subject: "Your Chat+ sign-in code",
          html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:28px;color:#0f172a"><h2>Your sign-in code</h2><p>Use this one-time code to sign in to Chat+.</p><div style="font-size:32px;font-weight:700;letter-spacing:10px;padding:18px;background:#eef2ff;border-radius:12px;text-align:center">${code}</div><p>This code expires in 10 minutes and can only be used once. If you did not request it, you can ignore this email.</p></div>`,
        })
      } catch (error) {
        await db.del(`login:otp:${emailKey}`)
        await db.del(cooldownKey)
        const smtpError = error as { code?: unknown; responseCode?: unknown; command?: unknown }
        console.error("[email-login] SMTP delivery failed", {
          code: typeof smtpError?.code === "string" ? smtpError.code.slice(0, 80) : undefined,
          responseCode: typeof smtpError?.responseCode === "number" ? smtpError.responseCode : undefined,
          command: typeof smtpError?.command === "string" ? smtpError.command.slice(0, 80) : undefined,
        })
      }
    }

    return json({ success: true, challengeToken, message: genericMessage })
  } catch (error) {
    if (cooldownKey) await db.del(cooldownKey).catch(() => {})
    console.error("[email-login] request failed", { name: error instanceof Error ? error.name : "UnknownError" })
    return json({ message: "Unable to process the sign-in request. Please try again shortly." }, 503)
  }
}
