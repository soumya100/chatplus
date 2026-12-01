import { db } from "@/lib/db"
import { rateLimit } from "@/lib/ratelimit"
import { createHash, randomBytes, timingSafeEqual } from "crypto"

const json = (body: unknown, status = 200) => Response.json(body, { status })

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null)
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : ""
    const code = typeof body?.code === "string" ? body.code.replace(/\s/g, "") : ""
    const challengeToken = typeof body?.challengeToken === "string" ? body.challengeToken : ""
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\\d{6}$/.test(code) || !/^[a-f0-9]{64}$/.test(challengeToken)) {
      return json({ message: "Enter the six-digit code sent to your email." }, 400)
    }

    const ip = (req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip") || "unknown").split(",")[0].trim().slice(0, 128)
    const emailHash = createHash("sha256").update(email).digest("hex")
    const [ipLimit, emailLimit] = await Promise.all([
      rateLimit(createHash("sha256").update(ip).digest("hex"), "email-login-verify-ip", { limit: 15, windowSeconds: 900 }),
      rateLimit(emailHash, "email-login-verify-email", { limit: 8, windowSeconds: 900 }),
    ])
    if (!ipLimit.success || !emailLimit.success) return json({ message: "Too many verification attempts. Request a new code later." }, 429)

    const otpKey = `auth:email-login-otp:${emailHash}`
    const raw = await db.get(otpKey) as string | { hash: string; challengeToken: string; attempts: number; createdAt: number } | null
    if (!raw) return json({ message: "This code is invalid or expired. Request a new one." }, 400)
    const record = (typeof raw === "string" ? JSON.parse(raw) : raw) as { hash: string; challengeToken: string; attempts: number; createdAt: number }
    if (!record || Date.now() - record.createdAt > 600_000 || record.attempts >= 5) {
      await db.del(otpKey)
      return json({ message: "This code is invalid or expired. Request a new one." }, 400)
    }

    const expectedChallenge = Buffer.from(record.challengeToken || "", "hex")
    const submittedChallenge = Buffer.from(challengeToken, "hex")
    if (expectedChallenge.length !== submittedChallenge.length || !timingSafeEqual(expectedChallenge, submittedChallenge)) {
      return json({ message: "This sign-in verification is no longer valid. Request a new code." }, 403)
    }

    const submittedHash = createHash("sha256").update(`${email}:${code}:${process.env.NEXTAUTH_SECRET || ""}`).digest("hex")
    const expectedHash = Buffer.from(record.hash, "hex")
    const submitted = Buffer.from(submittedHash, "hex")
    const isValid = expectedHash.length === submitted.length && timingSafeEqual(expectedHash, submitted)
    if (!isValid) {
      const incrementAttempts = `
        local raw = redis.call("GET", KEYS[1])
        if not raw then return 0 end
        local current = cjson.decode(raw)
        if current.challengeToken ~= ARGV[1] then return 0 end
        local attempts = tonumber(current.attempts) or 0
        if attempts >= 4 then
          redis.call("DEL", KEYS[1])
          return 5
        end
        current.attempts = attempts + 1
        local ttl = redis.call("TTL", KEYS[1])
        if ttl <= 0 then return 0 end
        redis.call("SET", KEYS[1], cjson.encode(current), "EX", ttl)
        return current.attempts
      `
      const attempts = Number(await db.eval(incrementAttempts, [otpKey], [challengeToken]))
      return json({ message: attempts >= 5 ? "Too many incorrect attempts. Request a new code." : "That code doesn't match. Check it and try again." }, 400)
    }

    const loginTicket = randomBytes(32).toString("hex")
    const ticketKey = "auth:email-login-ticket:" + createHash("sha256").update(loginTicket).digest("hex")
    const issueTicket = `
      local raw = redis.call("GET", KEYS[1])
      if not raw then return 0 end
      local record = cjson.decode(raw)
      if record.hash ~= ARGV[1] or record.challengeToken ~= ARGV[2] then return 0 end
      if (tonumber(record.attempts) or 0) >= 5 then return 0 end
      if (tonumber(ARGV[4]) - (tonumber(record.createdAt) or 0)) > 600000 then return 0 end
      local created = redis.call("SET", KEYS[2], ARGV[3], "NX", "EX", 180)
      if not created then return 0 end
      redis.call("DEL", KEYS[1])
      return 1
    `
    const issued = await db.eval(issueTicket, [otpKey, ticketKey], [submittedHash, challengeToken, email, String(Date.now())]) as number | string
    if (Number(issued) !== 1) return json({ message: "This code is invalid or expired. Request a new one." }, 400)

    return json({ success: true, loginTicket, message: "Email verified. Complete the sign-in step to continue." })
  } catch (error) {
    console.error("[email-login-otp] verification failed", error instanceof Error ? error.message : "unknown")
    return json({ message: "Unable to verify this sign-in code right now." }, 500)
  }
}
