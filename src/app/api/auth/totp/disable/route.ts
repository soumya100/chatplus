import { authOptions } from "@/lib/auth"
import { db } from "@/lib/db"
import { decryptTotpSecret, verifyTotp } from "@/lib/authenticator"
import bcrypt from "bcryptjs"
import { getServerSession } from "next-auth"
import { rateLimit } from "@/lib/ratelimit"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(req: Request) {
  const session = await getServerSession(authOptions)
  const userId = session?.user?.id
  if (!userId) return Response.json({ message: "Unauthorized" }, { status: 401 })
  const attemptLimit = await rateLimit(userId, "totp-disable", { limit: 5, windowSeconds: 900 })
  if (!attemptLimit.success) return Response.json({ message: "Too many authenticator attempts. Please wait before trying again." }, { status: 429 })

  const body = await req.json().catch(() => null)
  const password = typeof body?.password === "string" ? body.password : ""
  const code = typeof body?.code === "string" ? body.code.trim() : ""
  if (!password || password.length > 72 || !/^\d{6}$/.test(code)) {
    return Response.json({ message: "Enter your current password and authenticator code." }, { status: 400 })
  }

  const raw = await db.get(`user:${userId}`) as string | User | null
  if (!raw) return Response.json({ message: "Account not found" }, { status: 404 })
  const user = (typeof raw === "string" ? JSON.parse(raw) : raw) as User
  if (!user.password || !(await bcrypt.compare(password, user.password))) {
    return Response.json({ message: "Unable to verify your current password." }, { status: 403 })
  }
  if (!user.auth?.totp?.enabled || !user.auth.totp.encryptedSecret) {
    return Response.json({ message: "Authenticator verification is not enabled." }, { status: 409 })
  }

  try {
    const secret = decryptTotpSecret(user.auth.totp.encryptedSecret)
    const counter = verifyTotp(secret, code)
    if (counter === null) return Response.json({ message: "The authenticator code is incorrect or expired." }, { status: 400 })
    const consumed = await db.set(`auth:totp:used:${userId}:${counter}`, "1", { nx: true, ex: 90 })
    if (!consumed) return Response.json({ message: "This authenticator code has already been used." }, { status: 409 })
  } catch {
    return Response.json({ message: "Authenticator verification is temporarily unavailable." }, { status: 503 })
  }

  user.auth = { ...user.auth, totp: { enabled: false, disabledAt: Date.now() } }
  await db.set(`user:${userId}`, JSON.stringify(user))
  await db.del(`auth:totp:pending:${userId}`)
  await db.del(`auth:totp:recovery:${userId}`)
  return Response.json({ success: true, message: "Authenticator verification has been disabled." })
}
