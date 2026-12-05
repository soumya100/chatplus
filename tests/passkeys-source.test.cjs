const { test } = require("node:test")
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const read = path => readFileSync(path, "utf8")

test("passkey management requires a complete recent session and trusted origin", () => {
  const route = read("src/app/api/auth/passkeys/route.ts")
  assert.match(route, /getServerSession\(authOptions\)/)
  assert.match(route, /session\.user\.mfaPending/)
  assert.match(route, /requireRecentPasskeySession\(session\.user\)/)
  assert.match(route, /requirePasskeyOrigin\(req\)/)
  assert.match(route, /rateLimit\(userId/)
})

test("WebAuthn verification requires trusted RP, challenge and user verification", () => {
  const source = read("src/lib/passkey-webauthn.ts")
  for (const part of ["verifyRegistrationResponse", "verifyAuthenticationResponse"]) {
    const block = source.slice(source.indexOf("await " + part))
    assert.match(block, /expectedChallenge: challenge.challenge/)
    assert.match(block, /expectedOrigin: policy.origin/)
    assert.match(block, /expectedRPID: policy.rpID/)
    assert.match(block, /requireUserVerification: true/)
  }
  assert.match(source, /residentKey: "required"/)
  assert.match(source, /response.response.userHandle !== stored.userHandle/)
})

test("passkey login uses existing NextAuth MFA boundary", () => {
  const source = read("src/lib/auth.ts")
  assert.match(source, /credentials.loginMethod === "passkey"/)
  assert.match(source, /consumePasskeyTicket\(credentials.passkeyTicket, policy.origin\)/)
  assert.match(source, /ticket.authVersion/)
  assert.match(source, /const mfaPending = Boolean\(persisted.security\?\.twoFactorEnabled\)/)
  assert.match(source, /token.id = mfaPending \? "" : user.id/)
  const client = read("src/components/login/index.tsx")
  assert.match(client, /loginMethod: "passkey"/)
  assert.match(client, /await continueAfterPrimarySignIn\(\)/)
})

test("passkey feature fails closed and challenges expire", () => {
  const policy = read("src/lib/passkey-policy.ts")
  assert.match(policy, /PASSKEYS_ENABLED !== "true"/)
  assert.match(policy, /PASSKEY_CHALLENGE_TTL = 120/)
  assert.match(policy, /PASSKEY_TICKET_TTL = 60/)
  assert.match(policy, /request.headers.get\("origin"\) !== policy.origin/)
  assert.match(policy, /redis.call\("DEL", KEYS\[1\]\)/)
})

test("credential management enforces owner and origin inside Redis transaction", () => {
  const source = read("src/lib/passkey-store.ts")
  assert.match(source, /credential.userId ~= ARGV\[1\]/)
  assert.match(source, /credential.origin ~= ARGV\[2\]/)
  assert.match(source, /redis.call\("SREM", KEYS\[2\], ARGV\[3\]\)/)
  assert.match(source, /credential.counter/)
})

 test("login derives passkey availability from server config without a mount-time network request", () => {
  const page = read("src/app/(auth)/login/page.tsx")
  const login = read("src/components/login/index.tsx")
  assert.match(page, /passkeyPolicy\(\)/)
  assert.match(page, /passkeysAvailable=\{passkeysAvailable\}/)
  assert.match(login, /passkeysAvailable && window.isSecureContext/)
  assert.doesNotMatch(login, /fetch\("\/api\/auth\/passkeys\/login", \{ cache:/)
})


test("login recovery and signup links do not speculatively prefetch sensitive auth pages", () => {
  const login = read("src/components/login/index.tsx")
  assert.match(login, /<Link prefetch=\{false\} href="\/forgot-password"/)
  assert.match(login, /<Link prefetch=\{false\} href="\/signup"/)
})


test("passkey proof is revalidated before creating a session and completing pending MFA", () => {
  const source = read("src/lib/auth.ts")
  assert.match(source, /passkeyProof: \{ credentialId: ticket.credentialId, origin: ticket.origin, authVersion: ticket.authVersion \}/)
  assert.match(source, /proof.authVersion !== Number\(persisted.auth\?\.sessionVersion \|\| 0\)/)
  assert.match(source, /token.pendingPasskeyId = mfaPending \? proof\?\.credentialId : undefined/)
  assert.match(source, /credential\?\.userId === userId && credential.origin === origin/)
  assert.equal((source.match(/if \(!await passkeyStillValid\(\)\)/g) || []).length, 2)
  assert.match(source, /token.pendingPasskeyId = undefined/)
})
