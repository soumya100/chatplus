import { authOptions } from "@/lib/auth"
import { db } from "@/lib/db"
import { decryptTotpSecret, verifyTotp } from "@/lib/authenticator"
import { getServerSession } from "next-auth"
import { randomBytes, createHash } from "crypto"
import { rateLimit } from "@/lib/ratelimit"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(req: Request) {
  const session = await getServerSession(authOptions)
  const userId = session?.user?.id
  if (!userId) return Response.json({ message: "Unauthorized" }, { status: 401 })
  const attemptLimit = await rateLimit(userId, "totp-setup-verify", { limit: 10, windowSeconds: 900 })
  if (!attemptLimit.success) return Response.json({ message: "Too many authenticator attempts. Please wait before trying again." }, { status: 429 })

  const body = await req.json().catch(() => null)
  const code = typeof body?.code === "string" ? body.code.trim() : ""
  const challenge = typeof body?.challenge === "string" ? body.challenge : ""
  if (!/^\d{6}$/.test(code) || !/^[a-f0-9]{32}$/.test(challenge)) {
    return Response.json({ message: "Enter the 6-digit code and complete the current setup session." }, { status: 400 })
  }

  const pendingRaw = await db.get(`auth:totp:pending:${userId}`) as string | null
  if (!pendingRaw) return Response.json({ message: "Authenticator setup expired. Start again." }, { status: 410 })
  let pending: { encryptedSecret: string; challenge: string; createdAt: number }
  try { pending = JSON.parse(pendingRaw) } catch { return Response.json({ message: "Authenticator setup is invalid. Start again." }, { status: 410 }) }
  if (pending.challenge !== challenge || Date.now() - pending.createdAt > 600_000) {
    return Response.json({ message: "Authenticator setup expired. Start again." }, { status: 410 })
  }

  let secret: string
  try { secret = decryptTotpSecret(pending.encryptedSecret) } catch {
    return Response.json({ message: "Authenticator setup could not be verified. Start again." }, { status: 503 })
  }
  const counter = verifyTotp(secret, code)
  if (counter === null) return Response.json({ message: "That code is incorrect or expired. Check your authenticator and try again." }, { status: 400 })

  const consumed = await db.set(`auth:totp:setup-used:${userId}:${challenge}`, "1", { nx: true, ex: 600 })
  if (!consumed) return Response.json({ message: "This setup code has already been used." }, { status: 409 })

  const raw = await db.get(`user:${userId}`) as string | User | null
  if (!raw) return Response.json({ message: "Account not found" }, { status: 404 })
  const user = (typeof raw === "string" ? JSON.parse(raw) : raw) as User
  if (user.auth?.totp?.enabled) return Response.json({ message: "Authenticator verification is already enabled." }, { status: 409 })

  const recoveryCodes = Array.from({ length: 10 }, () => randomBytes(8).toString("hex").toUpperCase().match(/.{1,4}/g)!.join("-"))
  const recoveryHashes = recoveryCodes.map(value =>
    createHash("sha256").update(`${userId}:${value.replace(/-/g, "").toLowerCase()}:${process.env.NEXTAUTH_SECRET || ""}`).digest("hex")
  )
  const recoveryKey = `auth:totp:recovery:${userId}`
  user.auth = {
    ...user.auth,
    totp: { enabled: true, encryptedSecret: pending.encryptedSecret, enabledAt: Date.now(), recoveryCodeCount: recoveryCodes.length },
  }
  const pipeline = db.pipeline()
  pipeline.del(recoveryKey)
  pipeline.sadd(recoveryKey, ...recoveryHashes)
  pipeline.set(`user:${userId}`, JSON.stringify(user))
  await pipeline.exec()
  await db.del(`auth:totp:pending:${userId}`)
  return Response.json({
    success: true,
    message: "Authenticator verification is now enabled.",
    recoveryCodes,
  })
}
