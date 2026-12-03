import { createHash, randomBytes } from "crypto"
import bcrypt from "bcryptjs"
import { fetchRedis } from "@/helpers/redis"
import { db } from "@/lib/db"
import { rateLimit } from "@/lib/ratelimit"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const GENERIC_ERROR = "Invalid email or password"
const DUMMY_BCRYPT_HASH = "$2a$12$e80yq7yvN6Z8aC0x6mE7b.z6d5O/81s4Wz7rB5Z3f6T7U2e1q0n8."

export async function POST(request: Request) {
  try {
    const body = await request.json()
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : ""
    const password = typeof body?.password === "string" ? body.password : ""

    const atIndex = email.indexOf("@")
    const domainDot = email.lastIndexOf(".")
    const hasWhitespace = email.split("").some((character: string) => " \t\n\r\v\f".includes(character))
    const validEmail = email.length <= 254 && atIndex > 0 && atIndex === email.lastIndexOf("@") && domainDot > atIndex + 1 && domainDot < email.length - 1 && !hasWhitespace

    if (!validEmail || !password || password.length > 72) {
      await bcrypt.compare(password.slice(0, 72), DUMMY_BCRYPT_HASH)
      return Response.json({ message: GENERIC_ERROR }, { status: 401 })
    }

    const forwarded = request.headers.get("x-forwarded-for") || request.headers.get("x-real-ip") || "unknown"
    const ip = forwarded.split(",")[0].trim().slice(0, 128)
    const [ipLimit, emailLimit] = await Promise.all([
      rateLimit(createHash("sha256").update(ip).digest("hex"), "credentials-login-ip", { limit: 20, windowSeconds: 900 }),
      rateLimit(createHash("sha256").update(email).digest("hex"), "credentials-login-email", { limit: 10, windowSeconds: 900 })
    ])
    if (!ipLimit.success || !emailLimit.success) {
      await bcrypt.compare(password.slice(0, 72), DUMMY_BCRYPT_HASH)
      return Response.json({ message: GENERIC_ERROR }, { status: 429 })
    }

    const userId = await fetchRedis("get", "user:email:" + email) as string | null
    if (!userId) {
      await bcrypt.compare(password, DUMMY_BCRYPT_HASH)
      return Response.json({ message: GENERIC_ERROR }, { status: 401 })
    }

    const raw = await fetchRedis("get", "user:" + userId) as string | User | null
    if (!raw) {
      await bcrypt.compare(password, DUMMY_BCRYPT_HASH)
      return Response.json({ message: GENERIC_ERROR }, { status: 401 })
    }

    const user = (typeof raw === "string" ? JSON.parse(raw) : raw) as User
    if ((user as any).suspendedAt || !user.password || !(await bcrypt.compare(password, user.password))) {
      if (!user.password) await bcrypt.compare(password, DUMMY_BCRYPT_HASH)
      return Response.json({ message: GENERIC_ERROR }, { status: 401 })
    }

    if (!user.auth?.totp?.enabled) {
      return Response.json({ requiresTwoFactor: false })
    }

    const challengeToken = randomBytes(32).toString("hex")
    const challengeKey = "auth:totp:login:" + createHash("sha256").update(challengeToken).digest("hex")
    await db.set(challengeKey, user.id, { ex: 300 })
    return Response.json({ requiresTwoFactor: true, challengeToken, expiresIn: 300 })
  } catch {
    return Response.json({ message: "Unable to process sign in right now." }, { status: 503 })
  }
}
