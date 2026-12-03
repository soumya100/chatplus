import { getServerSession } from "next-auth"
import type { Session } from "next-auth"
import { authOptions } from "@/lib/auth"
import { db } from "@/lib/db"
import { rateLimit } from "@/lib/ratelimit"
import {
  createTotpUri,
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  getMatchingTotpCounter,
  hashRecoveryCode,
  verifyUserSecondFactor,
} from "@/lib/totp"

export const runtime = "nodejs"
const enableTotpScript = `
-- enable-chatplus-totp-atomically-v1
local pendingRaw = redis.call("GET", KEYS[1])
if not pendingRaw then return 0 end
local pending = cjson.decode(pendingRaw)
local now = tonumber(ARGV[2])
if pending.encryptedSecret ~= ARGV[1] or not pending.createdAt or tonumber(pending.createdAt) + 600000 < now then return 0 end
local userRaw = redis.call("GET", KEYS[2])
if not userRaw then return 0 end
local user = cjson.decode(userRaw)
if user.id ~= ARGV[5] or user.suspendedAt then return 0 end
local version = 0
if type(user.auth) == "table" then version = tonumber(user.auth.sessionVersion) or 0 end
if version ~= tonumber(ARGV[6]) then return 0 end
if type(user.security) ~= "table" then user.security = {} end
if user.security.twoFactorEnabled == true then return -1 end
if type(user.auth) ~= "table" then user.auth = {} end
if type(user.auth.totp) == "table" and user.auth.totp.enabled == true then return -1 end
user.auth.sessionVersion = (tonumber(user.auth.sessionVersion) or 0) + 1
user.security.twoFactorEnabled = true
user.security.totpSecretEncrypted = ARGV[1]
user.security.totpEnabledAt = now
user.security.lastTotpCounter = tonumber(ARGV[3])
user.security.recoveryCodeHashes = cjson.decode(ARGV[4])
redis.call("SET", KEYS[2], cjson.encode(user))
redis.call("DEL", KEYS[1])
return 1
`

const disableTotpScript = `
-- disable-chatplus-totp-atomically-v1
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local user = cjson.decode(raw)
if type(user.security) ~= "table" or user.security.twoFactorEnabled ~= true then return 0 end
if user.security.totpSecretEncrypted ~= ARGV[1] then return 0 end
if user.id ~= ARGV[3] or user.suspendedAt then return 0 end
local version = 0
if type(user.auth) == "table" then version = tonumber(user.auth.sessionVersion) or 0 end
if version ~= tonumber(ARGV[4]) then return 0 end
local previous = tonumber(user.security.lastTotpCounter or -1) or -1
if previous ~= tonumber(ARGV[2]) then return 0 end
user.security.twoFactorEnabled = nil
user.security.totpSecretEncrypted = nil
user.security.totpEnabledAt = nil
user.security.lastTotpCounter = nil
user.security.recoveryCodeHashes = nil
if type(user.auth) ~= "table" then user.auth = {} end
user.auth.sessionVersion = (tonumber(user.auth.sessionVersion) or 0) + 1
redis.call("SET", KEYS[1], cjson.encode(user))
redis.call("DEL", KEYS[2])
return 1
`

const json = (body: unknown, status = 200) => Response.json(body, { status })

async function authenticatedUser() {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) return { session: null, user: null }
  const raw = await db.get(`user:${session.user.id}`) as string | (User & Record<string, any>) | null
  const user = (typeof raw === "string" ? JSON.parse(raw) : raw) as (User & Record<string, any>) | null
  if (!user || user.id !== session.user.id || user.suspendedAt) return { session, user: null }
  return { session, user }
}

function hasRecentAuthentication(session: Session | null) {
  const authenticatedAt = Number(session?.user?.authenticatedAt || 0)
  return authenticatedAt > 0 && Date.now() - authenticatedAt <= 10 * 60 * 1000
}

export async function GET() {
  try {
    const { session, user } = await authenticatedUser()
    if (!session?.user?.id || !user) return json({ message: "Unauthorized" }, 401)
    const security = user.security || {}
    return json({
      twoFactorEnabled: Boolean(security.twoFactorEnabled && security.totpSecretEncrypted),
      totpEnabledAt: security.totpEnabledAt || null,
      recoveryCodesRemaining: Array.isArray(security.recoveryCodeHashes) ? security.recoveryCodeHashes.length : 0,
      availableMethods: ["totp", "recovery_code"],
    })
  } catch {
    return json({ message: "Unable to load security settings." }, 500)
  }
}

export async function POST(req: Request) {
  try {
    const { session, user } = await authenticatedUser()
    if (!session?.user?.id || !user) return json({ message: "Unauthorized" }, 401)
    if (!hasRecentAuthentication(session)) return json({ message: "Please sign in again before changing security settings." }, 403)

    const limit = await rateLimit(session.user.id, "totp-settings", { limit: 10, windowSeconds: 900 })
    if (!limit.success) return json({ message: "Too many security-setting attempts. Please try again later." }, 429)

    const body = await req.json().catch(() => null)
    const action = typeof body?.action === "string" ? body.action : ""

    if (action === "setup") {
      if (!/^[a-f0-9]{64}$/i.test(process.env.CHATPLUS_TOTP_ENCRYPTION_KEY || "")) return json({ message: "Authenticator setup is not configured on this deployment." }, 503)
      if (user.security?.twoFactorEnabled) return json({ message: "Authenticator verification is already enabled." }, 409)
      const secret = generateTotpSecret()
      const encryptedSecret = encryptTotpSecret(secret)
      await db.set(`user:${user.id}:totp:pending`, JSON.stringify({ encryptedSecret, createdAt: Date.now() }), { ex: 600 })
      return json({
        success: true,
        secret,
        otpauthUrl: createTotpUri(secret, user.email || ""),
        expiresInSeconds: 600,
      })
    }

    if (action === "verify") {
      const code = typeof body?.code === "string" ? body.code.replace(/\s/g, "") : ""
      if (!/^\d{6}$/.test(code)) return json({ message: "Enter the 6-digit code from your authenticator app." }, 400)
      const pendingRaw = await db.get(`user:${user.id}:totp:pending`) as string | { encryptedSecret: string; createdAt: number } | null
      if (!pendingRaw) return json({ message: "Your setup session expired. Start again." }, 410)
      const pending = (typeof pendingRaw === "string" ? JSON.parse(pendingRaw) : pendingRaw) as { encryptedSecret: string; createdAt: number }
      if (!pending?.encryptedSecret || Date.now() - pending.createdAt > 600_000) {
        await db.del(`user:${user.id}:totp:pending`)
        return json({ message: "Your setup session expired. Start again." }, 410)
      }
      const secret = decryptTotpSecret(pending.encryptedSecret)
      const matchedCounter = getMatchingTotpCounter(secret, code)
      if (matchedCounter === null) return json({ message: "That code is incorrect. Check your authenticator and try again." }, 400)

      const recoveryCodes = generateRecoveryCodes()
      const enabledAt = Date.now()
      const enabled = await db.eval(enableTotpScript, [
        `user:${user.id}:totp:pending`,
        `user:${user.id}`,
      ], [
        pending.encryptedSecret,
        String(enabledAt),
        String(matchedCounter),
        JSON.stringify(recoveryCodes.map(hashRecoveryCode)),
        user.id,
        String(Number(user.auth?.sessionVersion || 0)),
      ])
      if (Number(enabled) !== 1) return json({ message: "Your setup session is no longer valid. Start again." }, 409)
      return json({
        success: true,
        twoFactorEnabled: true,
        recoveryCodes,
        message: "Authenticator verification is now enabled. Save your recovery codes somewhere safe.",
      })
    }

    if (action === "disable") {
      const code = typeof body?.code === "string" ? body.code.trim() : ""
      const encrypted = user.security?.totpSecretEncrypted
      if (!user.security?.twoFactorEnabled || typeof encrypted !== "string") return json({ message: "Authenticator verification is not enabled." }, 409)
      if (!await verifyUserSecondFactor(user.id, user, code)) {
        return json({ message: "The authenticator or recovery code is incorrect or has already been used." }, 400)
      }

      // Reload after consuming a TOTP/recovery code so the atomic disable
      // operation compares against the latest replay counter and record.
      const latestRaw = await db.get(`user:${user.id}`) as string | (User & Record<string, any>) | null
      const latestUser = (typeof latestRaw === "string" ? JSON.parse(latestRaw) : latestRaw) as (User & Record<string, any>) | null
      const latestEncrypted = latestUser?.security?.totpSecretEncrypted
      if (!latestUser || latestUser.id !== user.id || !latestUser.security?.twoFactorEnabled || latestEncrypted !== encrypted || Number(latestUser.auth?.sessionVersion || 0) !== Number(user.auth?.sessionVersion || 0)) {
        return json({ message: "Your security settings changed. Refresh and try again." }, 409)
      }

      const previousCounter = Number(latestUser.security.lastTotpCounter ?? -1)
      const disabled = await db.eval(disableTotpScript, [
        `user:${user.id}`,
        `user:${user.id}:totp:pending`,
      ], [encrypted, String(previousCounter), user.id, String(Number(user.auth?.sessionVersion || 0))])
      if (Number(disabled) !== 1) return json({ message: "Your security settings changed. Refresh and try again." }, 409)
      return json({ success: true, twoFactorEnabled: false, message: "Two-step verification has been disabled." })
    }

    return json({ message: "Unsupported security action." }, 400)
  } catch (error) {
    console.error("[auth/totp] security operation failed", {
      name: error instanceof Error ? error.name : "UnknownError",
    })
    return json({ message: "Unable to update security settings. Please try again." }, 500)
  }
}
