import { authOptions } from "@/lib/auth"
import { db } from "@/lib/db"
import { decryptTotpSecret, verifyTotp } from "@/lib/authenticator"
import bcrypt from "bcryptjs"
import { getServerSession } from "next-auth"
import { createHash } from "crypto"
import { rateLimit } from "@/lib/ratelimit"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const DISABLE_TOTP = `
-- Verify and consume the second factor, then disable TOTP in one Redis transaction.
if ARGV[1] == "totp" then
  if redis.call("SET", KEYS[1], "1", "NX", "EX", 90) == false then return 0 end
elseif ARGV[1] == "recovery" then
  if redis.call("SREM", KEYS[2], ARGV[2]) ~= 1 then return 0 end
else
  return 0
end
redis.call("SET", KEYS[3], ARGV[3])
redis.call("DEL", KEYS[4])
redis.call("DEL", KEYS[5])
return 1
`

export async function POST(req: Request) {
  const session = await getServerSession(authOptions)
  const userId = session?.user?.id
  if (!userId) return Response.json({ message: "Unauthorized" }, { status: 401 })
  const attemptLimit = await rateLimit(userId, "totp-disable", { limit: 5, windowSeconds: 900 })
  if (!attemptLimit.success) return Response.json({ message: "Too many authenticator attempts. Please wait before trying again." }, { status: 429 })

  const body = await req.json().catch(() => null)
  const password = typeof body?.password === "string" ? body.password : ""
  const code = typeof body?.code === "string" ? body.code.trim() : ""
  if (!password || password.length > 72 || (!/^\d{6}$/.test(code) && !/^[a-f0-9]{4}(?:-[a-f0-9]{4}){3}$/i.test(code))) {
    return Response.json({ message: "Enter your current password and a valid authenticator or recovery code." }, { status: 400 })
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

  let mode: "totp" | "recovery"
  let secondFactorValue: string
  let replayKey = `auth:totp:used:${userId}:none`
  try {
    if (/^\d{6}$/.test(code)) {
      const secret = decryptTotpSecret(user.auth.totp.encryptedSecret)
      const counter = verifyTotp(secret, code)
      if (counter === null) return Response.json({ message: "The authenticator code is incorrect or expired." }, { status: 400 })
      mode = "totp"
      replayKey = `auth:totp:used:${userId}:${counter}`
      secondFactorValue = ""
    } else {
      const normalized = code.replace(/-/g, "").toLowerCase()
      const recoveryHash = createHash("sha256").update(`${userId}:${normalized}:${process.env.NEXTAUTH_SECRET || ""}`).digest("hex")
      mode = "recovery"
      secondFactorValue = recoveryHash
    }
  } catch {
    return Response.json({ message: "Authenticator verification is temporarily unavailable." }, { status: 503 })
  }

  user.auth = { ...user.auth, sessionVersion: Number(user.auth?.sessionVersion || 0) + 1, totp: { enabled: false, disabledAt: Date.now() } }
  try {
    const result = await db.eval(
      DISABLE_TOTP,
      [replayKey, `auth:totp:recovery:${userId}`, `user:${userId}`, `auth:totp:pending:${userId}`, `auth:totp:recovery:${userId}`],
      [mode, secondFactorValue, JSON.stringify(user)]
    ) as number | string
    if (Number(result) !== 1) {
      return Response.json({ message: "That authenticator or recovery code has already been used. Try a fresh code." }, { status: 409 })
    }
  } catch (error) {
    console.error("[totp] disable commit failed", error instanceof Error ? error.message : "unknown")
    return Response.json({ message: "Authenticator settings could not be updated. Please try again." }, { status: 503 })
  }

  return Response.json({ success: true, message: "Authenticator verification has been disabled." })
}
