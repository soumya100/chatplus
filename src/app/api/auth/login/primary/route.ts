import { db } from "@/lib/db"
import { fetchRedis } from "@/helpers/redis"
import { rateLimit } from "@/lib/ratelimit"
import bcrypt from "bcryptjs"
import { createHash, randomBytes } from "crypto"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Validates the primary factor without creating a NextAuth session. For accounts
// with TOTP enabled, it issues a short-lived, single-use second-factor challenge.
export async function POST(req: Request) {
  const body = await req.json().catch(() => null)
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : ""
  const password = typeof body?.password === "string" ? body.password : ""
  const generic = "Invalid email or password."
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !password || password.length > 72) {
    return Response.json({ message: generic }, { status: 400 })
  }

  const forwarded = req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip") || "unknown"
  const ip = forwarded.split(",")[0].trim().slice(0, 128)
  const [ipLimit, emailLimit] = await Promise.all([
    rateLimit(createHash("sha256").update(ip).digest("hex"), "credentials-login-ip", { limit: 20, windowSeconds: 900 }),
    rateLimit(createHash("sha256").update(email).digest("hex"), "credentials-login-email", { limit: 10, windowSeconds: 900 })
  ])
  if (!ipLimit.success || !emailLimit.success) return Response.json({ message: generic }, { status: 429 })

  const userId = await fetchRedis("get", "user:email:" + email) as string | null
  if (!userId) {
    await bcrypt.compare(password, "$2a$12$e80yq7yvN6Z8aC0x6mE7b.z6d5O/81s4Wz7rB5Z3f6T7U2e1q0n8.")
    return Response.json({ message: generic }, { status: 401 })
  }
  const raw = await fetchRedis("get", "user:" + userId) as string | User | null
  if (!raw) return Response.json({ message: generic }, { status: 401 })
  const user = (typeof raw === "string" ? JSON.parse(raw) : raw) as User
  if ((user as any).suspendedAt || !user.password || !(await bcrypt.compare(password, user.password))) {
    return Response.json({ message: generic }, { status: 401 })
  }

  if (!user.auth?.totp?.enabled) return Response.json({ requiresTwoFactor: false })

  const challengeToken = randomBytes(32).toString("hex")
  const challengeKey = "auth:totp:login:" + createHash("sha256").update(challengeToken).digest("hex")
  await db.set(challengeKey, user.id, { ex: 300 })
  return Response.json({ requiresTwoFactor: true, challengeToken, expiresIn: 300 })
}
