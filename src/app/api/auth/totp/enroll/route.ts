import { authOptions } from "@/lib/auth"
import { db } from "@/lib/db"
import { rateLimit } from "@/lib/ratelimit"
import { encryptTotpSecret, generateTotpSecret, totpProvisioningUri } from "@/lib/authenticator"
import bcrypt from "bcryptjs"
import { randomBytes } from "crypto"
import { getServerSession } from "next-auth"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(req: Request) {
  const session = await getServerSession(authOptions)
  const userId = session?.user?.id
  if (!userId) return Response.json({ message: "Unauthorized" }, { status: 401 })

  const limit = await rateLimit(userId, "totp-enroll", { limit: 5, windowSeconds: 900 })
  if (!limit.success) return Response.json({ message: "Too many setup attempts. Please try again later." }, { status: 429 })

  const body = await req.json().catch(() => null)
  const password = typeof body?.password === "string" ? body.password : ""
  if (!password || password.length > 72) return Response.json({ message: "Enter your current password to continue." }, { status: 400 })

  const raw = await db.get(`user:${userId}`) as string | User | null
  if (!raw) return Response.json({ message: "Account not found" }, { status: 404 })
  const user = (typeof raw === "string" ? JSON.parse(raw) : raw) as User
  if (!user.password || !(await bcrypt.compare(password, user.password))) {
    return Response.json({ message: "Unable to verify your current password." }, { status: 403 })
  }
  if (user.auth?.totp?.enabled) return Response.json({ message: "Authenticator verification is already enabled." }, { status: 409 })

  try {
    const secret = generateTotpSecret()
    const encryptedSecret = encryptTotpSecret(secret)
    const challenge = randomBytes(16).toString("hex")
    await db.set(`auth:totp:pending:${userId}`, JSON.stringify({ encryptedSecret, challenge, createdAt: Date.now() }), { ex: 600 })
    return Response.json({
      success: true,
      secret,
      challenge,
      provisioningUri: totpProvisioningUri(secret, user.email),
      expiresIn: 600,
    })
  } catch (error) {
    console.error("[totp] enrollment setup unavailable", error instanceof Error ? error.message : "unknown")
    return Response.json({ message: "Authenticator setup is temporarily unavailable. Contact the administrator." }, { status: 503 })
  }
}
