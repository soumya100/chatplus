import { UpstashRedisAdapter } from "@next-auth/upstash-redis-adapter"
import { NextAuthOptions } from "next-auth"
import CredentialsProvider from "next-auth/providers/credentials"
import GoogleProvider from "next-auth/providers/google"
import bcrypt from "bcryptjs"
import { createHash, randomBytes } from "crypto"
import { isIP } from "node:net"
import { db } from "./db"
import { fetchRedis } from "@/helpers/redis"
import { isSuperAdminEmail } from "@/lib/superadmin"
import { rateLimit } from "@/lib/ratelimit"
import { verifyUserSecondFactor } from "@/lib/totp"
import { migrateLegacyMfa } from "@/lib/migrate-legacy-mfa"
import { passkeyPolicy } from "@/lib/passkey-policy"
import { consumePasskeyTicket, getPasskey } from "@/lib/passkey-store"

type PasskeyProof = { credentialId: string; origin: string; authVersion: number }

async function validPasskeyProof(credentialId: string, origin: string, userId: string) {
    try {
        if (passkeyPolicy().origin !== origin) return false
        const credential = await getPasskey(credentialId)
        return credential?.userId === userId && credential.origin === origin
    } catch {
        return false
    }
}

// Constant-time dummy hash used to neutralize timing discrepancies for unknown accounts.
const DUMMY_BCRYPT_HASH = "$2a$12$e80yq7yvN6Z8aC0x6mE7b.z6d5O/81s4Wz7rB5Z3f6T7U2e1q0n8."

const consumeLoginOtp = `
-- verify-and-consume-chatplus-login-otp-v2
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local record = cjson.decode(raw)
if record.challengeToken ~= ARGV[1] then return 0 end
local createdAt = tonumber(record.createdAt or 0)
local now = tonumber(ARGV[3])
if createdAt <= 0 or createdAt + 600000 < now then
  redis.call("DEL", KEYS[1])
  return 0
end
local attempts = tonumber(record.attempts or 0) or 0
if attempts >= 5 then
  redis.call("DEL", KEYS[1])
  return 0
end
if record.hash ~= ARGV[2] then
  attempts = attempts + 1
  if attempts >= 5 then
    redis.call("DEL", KEYS[1])
    return 0
  end
  record.attempts = attempts
  local remaining = math.max(1, math.ceil((createdAt + 600000 - now) / 1000))
  redis.call("SET", KEYS[1], cjson.encode(record), "EX", remaining)
  return 0
end
redis.call("DEL", KEYS[1])
return 1
`

const providers: NextAuthOptions["providers"] = [
    CredentialsProvider({
        id: "credentials",
        name: "Credentials",
        credentials: {
            email: { label: "Email", type: "email" },
            password: { label: "Password", type: "password" },
            loginMethod: { label: "Login method", type: "text" },
            otp: { label: "Email OTP", type: "text" },
            challengeToken: { label: "Challenge token", type: "text" },
            passkeyTicket: { label: "Passkey ticket", type: "text" }
        },
        async authorize(credentials, req) {
            const genericError = "Invalid sign-in details"
            const headers = req.headers || {}
            const forwarded = process.env.VERCEL === "1" ? headers["x-vercel-forwarded-for"] : headers["x-forwarded-for"]
            const candidate = typeof forwarded === "string" ? forwarded.split(",")[0].trim() : ""
            const ip = isIP(candidate) ? candidate : "unknown"
            const ipKey = createHash("sha256").update(ip).digest("hex")
            const ipLimit = await rateLimit(ipKey, "primary-login", { limit: 30, windowSeconds: 900 })
            if (!ipLimit.success || !credentials) throw new Error(genericError)
            if (credentials.loginMethod === "passkey") {
                const policy = passkeyPolicy()
                if (headers["origin"] !== policy.origin) throw new Error(genericError)
                const ticket = await consumePasskeyTicket(credentials.passkeyTicket, policy.origin)
                if (!ticket) throw new Error(genericError)
                const raw = await fetchRedis("get", `user:${ticket.userId}`) as string | User | null
                const user = (typeof raw === "string" ? JSON.parse(raw) : raw) as User | null
                if (!user || user.id !== ticket.userId || (user as User & { suspendedAt?: number }).suspendedAt || Number(user.auth?.sessionVersion || 0) !== ticket.authVersion) throw new Error(genericError)
                // The existing JWT callback enforces MFA for this primary factor too.
                return { id: user.id, name: user.name, email: user.email, image: user.image,
                    passkeyProof: { credentialId: ticket.credentialId, origin: ticket.origin, authVersion: ticket.authVersion } }
            }
            if (!credentials.email) throw new Error(genericError)
            const email = credentials.email.trim().toLowerCase()
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 100) {
                if (credentials.password) await bcrypt.compare(credentials.password, DUMMY_BCRYPT_HASH)
                throw new Error(genericError)
            }

            let userId: string | null = null
            if (credentials.loginMethod === "email_otp") {
                const otp = typeof credentials.otp === "string" ? credentials.otp.replace(/\s/g, "") : ""
                const challengeToken = typeof credentials.challengeToken === "string" ? credentials.challengeToken : ""
                if (!/^\d{6}$/.test(otp) || !/^[a-f0-9]{64}$/.test(challengeToken)) throw new Error(genericError)

                const emailHash = createHash("sha256").update(email).digest("hex")
                const limit = await rateLimit(emailHash, "email-login-verify", { limit: 8, windowSeconds: 900 })
                if (!limit.success) throw new Error(genericError)

                const submittedHash = createHash("sha256").update(`${email}:${otp}:${process.env.NEXTAUTH_SECRET || ""}`).digest("hex")
                const consumed = await db.eval(consumeLoginOtp, [`login:otp:${emailHash}`], [
                    challengeToken,
                    submittedHash,
                    String(Date.now()),
                ])
                if (Number(consumed) !== 1) throw new Error(genericError)
                userId = await fetchRedis("get", `user:email:${email}`) as string | null
            } else {
                const password = credentials.password || ""
                const emailHash = createHash("sha256").update(email).digest("hex")
                const limit = await rateLimit(emailHash, "password-login", { limit: 10, windowSeconds: 900 })
                if (!limit.success) throw new Error(genericError)
                if (!password || Buffer.byteLength(password, "utf8") > 72) {
                    await bcrypt.compare(password, DUMMY_BCRYPT_HASH)
                    throw new Error(genericError)
                }
                userId = await fetchRedis("get", `user:email:${email}`) as string | null
                if (!userId) {
                    await bcrypt.compare(password, DUMMY_BCRYPT_HASH)
                    throw new Error(genericError)
                }
                const rawUser = await fetchRedis("get", `user:${userId}`) as string | User | null
                if (!rawUser) {
                    await bcrypt.compare(password, DUMMY_BCRYPT_HASH)
                    throw new Error(genericError)
                }
                const dbUser = (typeof rawUser === "string" ? JSON.parse(rawUser) : rawUser) as User
                if ((dbUser as any).suspendedAt || !dbUser.password) {
                    await bcrypt.compare(password, DUMMY_BCRYPT_HASH)
                    throw new Error(genericError)
                }
                if (!await bcrypt.compare(password, dbUser.password)) throw new Error(genericError)
            }

            if (!userId) throw new Error(genericError)
            const rawUser = await fetchRedis("get", `user:${userId}`) as string | User | null
            if (!rawUser) throw new Error(genericError)
            const dbUser = (typeof rawUser === "string" ? JSON.parse(rawUser) : rawUser) as User
            if ((dbUser as any).suspendedAt || dbUser.id !== userId || dbUser.email?.toLowerCase() !== email) throw new Error(genericError)

            // The JWT callback creates a restricted MFA-pending token when required.
            // No full application session is issued until the second factor succeeds.
            return { id: dbUser.id, name: dbUser.name, email: dbUser.email, image: dbUser.image }
        }
    })
]

const googleClientId = process.env.GOOGLE_CLIENT_ID
const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET
if (googleClientId && googleClientSecret) {
    providers.push(GoogleProvider({ clientId: googleClientId, clientSecret: googleClientSecret }))
}

export const authOptions: NextAuthOptions = {
    adapter: UpstashRedisAdapter(db),
    session: { strategy: "jwt" },
    secret: process.env.NEXTAUTH_SECRET,
    pages: { signIn: "/login", error: "/login" },
    providers,
    callbacks: {
        async jwt({ token, user, trigger, session }) {
            if (user) {
                const storedUser = await fetchRedis("get", `user:${user.id}`) as string | User | null
                if (!storedUser) return { ...token, id: "", exp: 0 }
                let persisted = (typeof storedUser === "string" ? JSON.parse(storedUser) : storedUser) as User & { security?: { twoFactorEnabled?: boolean } }
                const proof = (user as typeof user & { passkeyProof?: PasskeyProof }).passkeyProof
                if (proof && (proof.authVersion !== Number(persisted.auth?.sessionVersion || 0) ||
                    !await validPasskeyProof(proof.credentialId, proof.origin, user.id))) {
                    return { ...token, id: "", mfaPending: false, exp: 0 }
                }
                if (persisted.id === user.id && persisted.auth?.totp?.enabled && !(persisted as any).suspendedAt) {
                    try {
                        await migrateLegacyMfa(user.id, persisted)
                        const migrated = await fetchRedis("get", `user:${user.id}`) as string | User | null
                        if (!migrated) return { ...token, id: "", exp: 0 }
                        persisted = typeof migrated === "string" ? JSON.parse(migrated) : migrated
                        if (!persisted.security?.twoFactorEnabled) return { ...token, id: "", exp: 0 }
                    } catch {
                        return { ...token, id: "", exp: 0 }
                    }
                }
                if (persisted.id !== user.id || persisted.auth?.totp?.enabled || (persisted as any)?.suspendedAt) return { ...token, id: "", exp: 0 }

                if (proof && !await validPasskeyProof(proof.credentialId, proof.origin, user.id)) {
                    return { ...token, id: "", mfaPending: false, exp: 0 }
                }
                const mfaPending = Boolean(persisted.security?.twoFactorEnabled)
                // Keep the verified credential bound to the pending MFA attempt.
                // Do not expose this proof to the browser session or accept it from session updates.
                token.pendingPasskeyId = mfaPending ? proof?.credentialId : undefined
                token.pendingPasskeyOrigin = mfaPending ? proof?.origin : undefined
                token.id = mfaPending ? "" : user.id
                token.mfaPending = mfaPending
                token.mfaUserId = mfaPending ? user.id : undefined
                token.mfaChallengeIssuedAt = mfaPending ? Date.now() : undefined
                token.mfaChallengeId = mfaPending ? randomBytes(32).toString("hex") : undefined
                if (token.mfaChallengeId) {
                    await db.set(`auth:mfa:challenge:${token.mfaChallengeId}`, user.id, { ex: 300 })
                }
                token.authenticatedAt = Date.now()
                token.authVersion = Number(persisted.auth?.sessionVersion || 0)
                token.email = user.email
                token.name = user.name
                token.picture = user.image
                token.isSuperAdmin = !mfaPending && isSuperAdminEmail(user.email)
                db.sadd("users", user.id).catch(() => {})
                if (user.name) db.set(`user:name:${user.name.toLowerCase().trim()}`, user.id).catch(() => {})
                return token
            }

            if (token?.mfaPending) {
                const pendingUserId = typeof token.mfaUserId === "string" ? token.mfaUserId : ""
                const challengeId = typeof token.mfaChallengeId === "string" ? token.mfaChallengeId : ""
                if (!/^[a-f0-9]{64}$/.test(challengeId) || !pendingUserId || Date.now() - Number(token.mfaChallengeIssuedAt || 0) > 5 * 60 * 1000) {
                    return { ...token, id: "", mfaPending: false, mfaUserId: undefined, exp: 0 }
                }

                const pendingPasskeyId = token.pendingPasskeyId
                const pendingPasskeyOrigin = token.pendingPasskeyOrigin
                const passkeyStillValid = async () => pendingPasskeyId === undefined ||
                    (typeof pendingPasskeyId === "string" && typeof pendingPasskeyOrigin === "string" &&
                        await validPasskeyProof(pendingPasskeyId, pendingPasskeyOrigin, pendingUserId))
                if (!await passkeyStillValid()) {
                    return { ...token, id: "", mfaPending: false, mfaUserId: undefined, exp: 0 }
                }

                if (trigger === "update" && typeof (session as any)?.mfaCode === "string") {
                    const limit = await rateLimit(pendingUserId, "mfa-verify", { limit: 8, windowSeconds: 900 })
                    if (limit.success) {
                        const raw = await db.get(`user:${pendingUserId}`) as string | (User & Record<string, any>) | null
                        const pendingUser = (typeof raw === "string" ? JSON.parse(raw) : raw) as (User & Record<string, any>) | null
                        if (pendingUser && pendingUser.id === pendingUserId && !pendingUser.suspendedAt && !pendingUser.auth?.totp?.enabled &&
                            Number(token.authVersion || 0) === Number(pendingUser.auth?.sessionVersion || 0) &&
                            !(pendingUser.passwordChangedAt && Number(token.mfaChallengeIssuedAt || 0) < Number(pendingUser.passwordChangedAt)) &&
                            await verifyUserSecondFactor(pendingUserId, pendingUser, String((session as any).mfaCode), challengeId)) {
                            if (!await passkeyStillValid()) {
                                return { ...token, id: "", mfaPending: false, mfaUserId: undefined, exp: 0 }
                            }
                            token.pendingPasskeyId = undefined
                            token.pendingPasskeyOrigin = undefined
                            token.mfaChallengeId = undefined
                            token.id = pendingUserId
                            token.mfaPending = false
                            token.mfaUserId = undefined
                            token.mfaChallengeIssuedAt = undefined
                            token.authenticatedAt = Date.now()
                            token.email = pendingUser.email
                            token.name = pendingUser.name
                            token.picture = pendingUser.image
                            token.isSuperAdmin = isSuperAdminEmail(pendingUser.email)
                        }
                    }
                }

                if (token.mfaPending) return { ...token, id: "" }
            }

            if (!token?.id || typeof token.id !== "string") {
                return { ...token, id: "", exp: 0 }
            }

            const dbUserResult = await fetchRedis("get", `user:${token.id}`) as string | User | null
            if (!dbUserResult) {
                return { ...token, id: "", exp: 0 }
            }

            const dbUser = (typeof dbUserResult === "string" ? JSON.parse(dbUserResult) : dbUserResult) as User & { passwordChangedAt?: number }
            if (Number(token.authVersion || 0) !== Number(dbUser.auth?.sessionVersion || 0)) return { ...token, id: "", exp: 0 }
            if (dbUser.auth?.totp?.enabled || (dbUser as any)?.suspendedAt) return { ...token, id: "", exp: 0 }
            if (dbUser.passwordChangedAt && (!token.authenticatedAt || Number(token.authenticatedAt) < Number(dbUser.passwordChangedAt))) return { ...token, id: "", exp: 0 }
            if (!dbUser?.id || dbUser.id !== token.id) {
                return { ...token, id: "", exp: 0 }
            }

            return {
                ...token,
                id: dbUser.id,
                name: dbUser.name,
                email: dbUser.email,
                picture: dbUser.image,
                isSuperAdmin: isSuperAdminEmail(dbUser.email)
            }
        },
        async session({ session, token }) {
            if (!token?.id || typeof token.id !== "string" || token.id.length === 0) {
                if (session.user) {
                    session.user.id = ""
                    session.user.isSuperAdmin = false
                    session.user.mfaPending = Boolean(token?.mfaPending)
                    delete session.user.authVersion
                    session.user.authenticatedAt = Number(token?.authenticatedAt || 0)
                }
                if (!token?.mfaPending) session.expires = new Date(0).toISOString()
                return session
            }
            session.user.id = token.id
            session.user.email = token.email
            session.user.image = token.picture
            session.user.name = token.name
            session.user.isSuperAdmin = Boolean(token.isSuperAdmin)
            session.user.mfaPending = false
            session.user.authVersion = Number(token.authVersion || 0)
            session.user.authenticatedAt = Number(token.authenticatedAt || (Number(token.iat || 0) * 1000))
            return session
        },
        redirect({ url, baseUrl }) {
            if (url.startsWith("/") && !url.startsWith("//")) return `${baseUrl}${url}`
            try {
                const candidate = new URL(url)
                const trustedOrigin = new URL(baseUrl).origin
                if (candidate.origin === trustedOrigin) return candidate.toString()
            } catch {
                // Invalid redirect input is untrusted and must never be returned as-is.
            }
            return `${baseUrl}/dashboard`
        }
    }
}
