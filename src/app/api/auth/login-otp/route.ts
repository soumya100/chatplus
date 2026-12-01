import { db } from "@/lib/db"
import { fetchRedis } from "@/helpers/redis"
import { rateLimit } from "@/lib/ratelimit"
import { isEmailConfigured, sendEmail } from "@/lib/email"
import { createHash, randomBytes, randomInt } from "crypto"

export const runtime = "nodejs"
export const maxDuration = 20

const json = (body: unknown, status = 200) => Response.json(body, { status })
const normalizeEmail = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : ""
const GENERIC_MESSAGE = "If an account matches that email, a sign-in code will arrive shortly."

export async function POST(req: Request) {
  let cooldownKey: string | null = null
  let challengeToken = ""
  try {
    const body = await req.json().catch(() => null)
    const email = normalizeEmail(body?.email)
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 100) {
      return json({ message: "Enter a valid email address." }, 400)
    }

    const emailHash = createHash("sha256").update(email).digest("hex")
    const ip = (req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip") || "unknown").split(",")[0].trim().slice(0, 128)
    const [ipLimit, emailLimit] = await Promise.all([
      rateLimit(createHash("sha256").update(ip).digest("hex"), "email-login-otp-ip", { limit: 5, windowSeconds: 3600 }),
      rateLimit(emailHash, "email-login-otp-email", { limit: 3, windowSeconds: 900 }),
    ])
    if (!ipLimit.success || !emailLimit.success) {
      return json({ message: "Too many sign-in code requests. Please wait before trying again." }, 429)
    }
    if (!isEmailConfigured()) {
      return json({ message: "Email sign-in is temporarily unavailable. Please try again later." }, 503)
    }

    challengeToken = randomBytes(32).toString("hex")
    cooldownKey = `auth:email-login-cooldown:${emailHash}`
    const cooldown = await db.set(cooldownKey, "1", { nx: true, ex: 60 })
    if (!cooldown) {
      const existingOtp = await db.get(`auth:email-login-otp:${emailHash}`) as string | { challengeToken?: string } | null
      const current = (typeof existingOtp === "string" ? JSON.parse(existingOtp) : existingOtp) as { challengeToken?: string } | null
      return json({ success: true, challengeToken: current?.challengeToken || challengeToken, message: GENERIC_MESSAGE })
    }

    const userId = await fetchRedis("get", `user:email:${email}`) as string | null
    if (!userId) return json({ success: true, challengeToken, message: GENERIC_MESSAGE })

    const rawUser = await fetchRedis("get", `user:${userId}`) as string | User | null
    const user = (typeof rawUser === "string" ? JSON.parse(rawUser) : rawUser) as User | null
    if (!user || user.id !== userId || user.email.trim().toLowerCase() !== email || (user as any).suspendedAt) {
      return json({ success: true, challengeToken, message: GENERIC_MESSAGE })
    }

    const code = String(randomInt(0, 1_000_000)).padStart(6, "0")
    const codeHash = createHash("sha256").update(`${email}:${code}:${process.env.NEXTAUTH_SECRET || ""}`).digest("hex")
    await db.set(`auth:email-login-otp:${emailHash}`, JSON.stringify({
      hash: codeHash,
      challengeToken,
      attempts: 0,
      createdAt: Date.now(),
    }), { ex: 600 })

    await sendEmail({
      to: email,
      subject: "Your Chat+ sign-in code",
      html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:28px;color:#0f172a"><h2>Your sign-in code</h2><p>Use this one-time code to sign in to Chat+.</p><div style="font-size:32px;font-weight:700;letter-spacing:10px;padding:18px;background:#eef2ff;border-radius:12px;text-align:center">${code}</div><p>This code expires in 10 minutes. If you did not request it, you can ignore this email.</p></div>`,
    })

    return json({ success: true, challengeToken, message: GENERIC_MESSAGE })
  } catch (error) {
    if (cooldownKey) {
      try { await db.del(cooldownKey) } catch (cleanupError) {
        console.error("[email-login-otp] failed to clear cooldown", cleanupError)
      }
    }
    console.error("[email-login-otp] delivery failed", error instanceof Error ? error.message : "unknown")
    return json({ success: true, challengeToken: challengeToken || randomBytes(32).toString("hex"), message: GENERIC_MESSAGE })
  }
}
