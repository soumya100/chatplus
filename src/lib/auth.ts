import { UpstashRedisAdapter } from "@next-auth/upstash-redis-adapter"
import { NextAuthOptions } from "next-auth"
import CredentialsProvider from "next-auth/providers/credentials"
import GoogleProvider from "next-auth/providers/google"
import bcrypt from "bcryptjs"
import { db } from "./db"
import { fetchRedis } from "@/helpers/redis"
import { isSuperAdminEmail } from "@/lib/superadmin"
import { decryptTotpSecret, verifyTotp } from "@/lib/authenticator"
import { rateLimit } from "@/lib/ratelimit"
import { createHash, randomBytes } from "crypto"

// VAPT Timing Attack Mitigation:
// Constant-time dummy hash used to neutralize timing discrepancies when querying non-existent accounts
const DUMMY_BCRYPT_HASH = "$2a$12$e80yq7yvN6Z8aC0x6mE7b.z6d5O/81s4Wz7rB5Z3f6T7U2e1q0n8."

const providers: NextAuthOptions["providers"] = [
    CredentialsProvider({
        id: "credentials",
        name: "Credentials",
        credentials: {
            email: { label: "Email", type: "email" },
            password: { label: "Password", type: "password" },
            totpCode: { label: "Authenticator code", type: "text" },
            recoveryCode: { label: "Recovery code", type: "text" },
            challengeToken: { label: "Second-factor challenge", type: "text" }
        },
        async authorize(credentials, req) {
            // VAPT Hardening: Generic error message to prevent account enumeration
            const genericError = "Invalid email or password"

            // Complete a short-lived second-factor challenge created only after
            // password verification or a successful Google OAuth callback.
            if (typeof credentials?.challengeToken === "string") {
                const challengeToken = credentials.challengeToken
                if (!/^[a-f0-9]{64}$/.test(challengeToken)) throw new Error(genericError)
                const challengeKey = "auth:totp:login:" + createHash("sha256").update(challengeToken).digest("hex")
                const challengeUserId = await db.get(challengeKey) as string | null
                if (!challengeUserId) throw new Error(genericError)
                const raw = await fetchRedis("get", "user:" + challengeUserId) as string | User | null
                if (!raw) throw new Error(genericError)
                const account = (typeof raw === "string" ? JSON.parse(raw) : raw) as User
                const secondFactorLimit = await rateLimit(account.id, "totp-login-verify", { limit: 10, windowSeconds: 900 })
                if (!secondFactorLimit.success) throw new Error(genericError)
                if (!account.auth?.totp?.enabled || !account.auth.totp.encryptedSecret) throw new Error(genericError)
                const code = typeof credentials.totpCode === "string" ? credentials.totpCode.trim() : ""
                const recoveryCode = typeof credentials.recoveryCode === "string" ? credentials.recoveryCode.trim() : ""
                let mode: "totp" | "recovery"
                let factorKey: string
                let factorValue: string
                if (code && !recoveryCode) {
                    let counter: number | null
                    try { counter = verifyTotp(decryptTotpSecret(account.auth.totp.encryptedSecret), code) } catch { throw new Error(genericError) }
                    if (counter === null) throw new Error(genericError)
                    mode = "totp"
                    factorKey = "auth:totp:used:" + account.id + ":" + counter
                    factorValue = "1"
                } else if (recoveryCode && !code) {
                    const normalized = recoveryCode.replace(/[^a-f0-9]/gi, "").toLowerCase()
                    if (!/^[a-f0-9]{16}$/.test(normalized)) throw new Error(genericError)
                    mode = "recovery"
                    factorKey = "auth:totp:recovery:" + account.id
                    factorValue = createHash("sha256").update(account.id + ":" + normalized + ":" + (process.env.NEXTAUTH_SECRET || "")).digest("hex")
                } else {
                    throw new Error(genericError)
                }
                const consumeChallenge = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == "totp" then
  if redis.call("SET", KEYS[2], "1", "NX", "EX", 90) == false then return 0 end
elseif ARGV[2] == "recovery" then
  if redis.call("SREM", KEYS[2], ARGV[3]) ~= 1 then return 0 end
else return 0 end
redis.call("DEL", KEYS[1])
return 1
`
                const consumed = await db.eval(consumeChallenge, [challengeKey, factorKey], [challengeUserId, mode, factorValue]) as number | string
                if (Number(consumed) !== 1) throw new Error(genericError)
                return { id: account.id, name: account.name, email: account.email, image: account.image }
            }

            if (!credentials?.email || !credentials?.password) {
                throw new Error(genericError)
            }

            const email = credentials.email.trim().toLowerCase()
            const password = credentials.password
            const forwarded = req.headers?.["x-forwarded-for"] || req.headers?.["x-real-ip"] || "unknown"
            const ip = String(forwarded).split(",")[0].trim().slice(0, 128)
            const [ipLimit, emailLimit] = await Promise.all([
                rateLimit(createHash("sha256").update(ip).digest("hex"), "credentials-login-ip", { limit: 20, windowSeconds: 900 }),
                rateLimit(createHash("sha256").update(email).digest("hex"), "credentials-login-email", { limit: 10, windowSeconds: 900 })
            ])
            if (!ipLimit.success || !emailLimit.success) {
                await bcrypt.compare(password, DUMMY_BCRYPT_HASH)
                throw new Error(genericError)
            }

            // Basic email pattern sanity check
            const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
            if (!emailRegex.test(email) || password.length > 72) {
                await bcrypt.compare(password, DUMMY_BCRYPT_HASH)
                throw new Error(genericError)
            }

            // Retrieve User ID mapped to email in Redis
            const userId = (await fetchRedis("get", `user:email:${email}`)) as string | null

            if (!userId) {
                // Neutralize timing attack: execute dummy hash comparison
                await bcrypt.compare(password, DUMMY_BCRYPT_HASH)
                throw new Error(genericError)
            }

            // Retrieve User profile from Redis
            const rawUser = (await fetchRedis("get", `user:${userId}`)) as string | User | null

            if (!rawUser) {
                await bcrypt.compare(password, DUMMY_BCRYPT_HASH)
                throw new Error(genericError)
            }

            const dbUser = (typeof rawUser === "string" ? JSON.parse(rawUser) : rawUser) as User
            if ((dbUser as any).suspendedAt) {
                await bcrypt.compare(password, DUMMY_BCRYPT_HASH)
                throw new Error(genericError)
            }

            // If account was created via OAuth without a local password
            if (!dbUser.password) {
                await bcrypt.compare(password, DUMMY_BCRYPT_HASH)
                throw new Error("This account was created with Google. Please use 'Sign in with Google'.")
            }

            // Verify password using bcrypt
            const isPasswordValid = await bcrypt.compare(password, dbUser.password)
            if (!isPasswordValid) {
                throw new Error(genericError)
            }

            // Enforce the configured second factor before NextAuth can mint a session.
            // TOTP time-steps and recovery codes are both single-use across app instances.
            if (dbUser.auth?.totp?.enabled) {
                const code = typeof credentials.totpCode === "string" ? credentials.totpCode.trim() : ""
                const recoveryCode = typeof credentials.recoveryCode === "string" ? credentials.recoveryCode.trim() : ""
                if (code) {
                    if (!dbUser.auth.totp.encryptedSecret) throw new Error(genericError)
                    try {
                        const secret = decryptTotpSecret(dbUser.auth.totp.encryptedSecret)
                        const counter = verifyTotp(secret, code)
                        if (counter === null) throw new Error(genericError)
                        const consumed = await db.set("auth:totp:used:" + dbUser.id + ":" + counter, "1", { nx: true, ex: 90 })
                        if (!consumed) throw new Error(genericError)
                    } catch {
                        throw new Error(genericError)
                    }
                } else if (recoveryCode) {
                    const normalized = recoveryCode.replace(/[^a-f0-9]/gi, "").toLowerCase()
                    if (!/^[a-f0-9]{16}$/.test(normalized)) throw new Error(genericError)
                    const recoveryHash = createHash("sha256").update(dbUser.id + ":" + normalized + ":" + (process.env.NEXTAUTH_SECRET || "")).digest("hex")
                    const consumed = await db.eval(
                        "return redis.call('SREM', KEYS[1], ARGV[1])",
                        ["auth:totp:recovery:" + dbUser.id],
                        [recoveryHash]
                    ) as number | string
                    if (Number(consumed) !== 1) throw new Error(genericError)
                } else {
                    throw new Error(genericError)
                }
            }

            // VAPT: Never expose password or internal metadata in returned user object
            return {
                id: dbUser.id,
                name: dbUser.name,
                email: dbUser.email,
                image: dbUser.image
            }
        }
    })
]

// Conditionally enable Google Provider if environment variables are configured
const googleClientId = process.env.GOOGLE_CLIENT_ID
const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET

if (googleClientId && googleClientSecret) {
    providers.push(
        GoogleProvider({
            clientId: googleClientId,
            clientSecret: googleClientSecret
        })
    )
}

export const authOptions: NextAuthOptions = {
    adapter: UpstashRedisAdapter(db),
    session: {
        strategy: "jwt"
    },
    secret: process.env.NEXTAUTH_SECRET,
    pages: {
        signIn: "/login",
        error: "/login"
    },
    providers,
    callbacks: {
        async signIn({ user, account }) {
            // Google OAuth must not become a bypass around an enabled authenticator.
            // Accounts with TOTP enabled must use the password + TOTP credential flow.
            if (account?.provider === "google" && user.email) {
                const email = user.email.trim().toLowerCase()
                const linkedId = await fetchRedis("get", "user:email:" + email) as string | null
                if (linkedId) {
                    const raw = await fetchRedis("get", "user:" + linkedId) as string | User | null
                    const linkedUser = typeof raw === "string" ? JSON.parse(raw) as User : raw
                    if (linkedUser?.auth?.totp?.enabled) {
                        const challengeToken = randomBytes(32).toString("hex")
                        const challengeKey = "auth:totp:login:" + createHash("sha256").update(challengeToken).digest("hex")
                        await db.set(challengeKey, linkedId, { ex: 300 })
                        return "/login?twoFactorToken=" + challengeToken
                    }
                }
            }
            return true
        },
        async jwt({ token, user }) {
            if (user) {
                const storedUser = await fetchRedis("get", `user:${user.id}`) as string | User | null
                const persisted = storedUser
                    ? (typeof storedUser === "string" ? JSON.parse(storedUser) : storedUser) as User
                    : null
                if ((persisted as any)?.suspendedAt) return { ...token, id: "", exp: 0 }
                token.id = user.id
                token.email = user.email
                token.name = user.name
                token.picture = user.image
                token.isSuperAdmin = isSuperAdminEmail(user.email)
                token.authVersion = Number(persisted?.auth?.sessionVersion || 0)

                // Ensure user is indexed in global users set and username search indices
                db.sadd('users', user.id).catch(() => {})
                if (user.name) {
                    db.set(`user:name:${user.name.toLowerCase().trim()}`, user.id).catch(() => {})
                }
                return token
            }

            // A JWT is not proof that the account still exists. Re-check the
            // authoritative user record on refresh so deleted accounts lose
            // access instead of retaining a valid-looking stale session.
            if (!token?.id || typeof token.id !== "string") {
                return { ...token, id: "", exp: 0 }
            }

            const dbUserResult = (await fetchRedis("get", `user:${token.id}`)) as string | User | null

            // NextAuth's JWT callback must return a JWT, not null. An empty subject
            // prevents API authorization; an expired token forces re-authentication.
            // Never fall back to stale claims when the account has been removed.
            if (!dbUserResult) {
                return { ...token, id: "", exp: 0 }
            }

            const dbUser = (typeof dbUserResult === "string" ? JSON.parse(dbUserResult) : dbUserResult) as User
            if ((dbUser as any)?.suspendedAt) {
                return { ...token, id: "", exp: 0 }
            }
            if (Number(token.authVersion || 0) !== Number(dbUser.auth?.sessionVersion || 0)) {
                return { ...token, id: "", exp: 0 }
            }
            if ((dbUser as any)?.passwordChangedAt && (!token.iat || Number(token.iat) * 1000 < Number((dbUser as any).passwordChangedAt))) {
                return { ...token, id: "", exp: 0 }
            }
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
                session.expires = new Date(0).toISOString()
                if (session.user) session.user.id = ""
                return session
            }
            if (token) {
                session.user.id = token.id
                session.user.email = token.email
                session.user.image = token.picture
                session.user.name = token.name
                session.user.isSuperAdmin = Boolean(token.isSuperAdmin)
            }
            return session
        },
        redirect({ url, baseUrl }) {
            if (url.startsWith("/") && !url.startsWith("//")) return `${baseUrl}${url}`

            // Malformed URLs must fall back safely instead of throwing during
            // the OAuth/callback redirect flow.
            try {
                const candidate = new URL(url)
                const trustedOrigin = new URL(baseUrl).origin
                if (candidate.origin === trustedOrigin) return candidate.toString()
            } catch {
                // Invalid redirect input is untrusted; use the app dashboard.
            }

            return `${baseUrl}/dashboard`
        }
    }
}
