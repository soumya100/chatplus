const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { Redis } = require("@upstash/redis");
const { request } = require("playwright");
const bcrypt = require("bcryptjs");
const { freshTotp } = require("./staging-passkey-totp.cjs");
const { verifyPasskeys } = require("./staging-passkeys-e2e.cjs");
const { assertCredentialsOrigin, prepareBrowserContext } = require("./staging-target.cjs");

const base = "http://localhost:3102";
const prefix = "ci-passkeys:";
const redis = "http://127.0.0.1:8079";

async function enrollAuthenticator(base, email, password, id) {
  const client = await request.newContext({ baseURL: base, maxRedirects: 0 });
  try {
    if (base === "http://localhost:3102") {
      const providers = await client.get("/api/auth/providers");
      await assertCredentialsOrigin(base, { status: providers.status(), json: () => providers.json() });
    } else {
      await prepareBrowserContext({ request: client }, base);
    }
    const { csrfToken } = await (await client.get("/api/auth/csrf")).json();
    const login = await client.post("/api/auth/callback/credentials", {
      form: { csrfToken, email, password, callbackUrl: base + "/dashboard", json: "true" },
    });
    assert.equal(login.status(), 200);
    const current = await (await client.get("/api/auth/session")).json();
    assert.ok(current.user?.id === id && !current.user.mfaPending, "Unexpected enrollment account");
    const setup = await client.post("/api/auth/totp", { data: { action: "setup" } });
    assert.equal(setup.status(), 200, "TOTP setup");
    const { secret, enrollmentId } = await setup.json();
    const { counter, code } = await freshTotp(secret);
    const response = await client.post("/api/auth/totp", { data: { action: "verify", enrollmentId, code } });
    assert.equal(response.status(), 200, "TOTP enrollment");
    assert.equal((await response.json()).twoFactorEnabled, true);
    const session = await (await client.get("/api/auth/session")).json();
    assert.ok(!session?.user?.id, "enrollment must invalidate the prior session");
    return { totpSecret: secret, lastCounter: counter };
  } finally {
    await client.dispose();
  }
}

// Only create new, unlisted, synthetic users. Never reset an existing user's MFA.
// The email index expires independently even if an auth update rewrites the profile.
const createFixture = `
if redis.call('EXISTS', KEYS[1], KEYS[2]) ~= 0 then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', 1800)
redis.call('SET', KEYS[2], ARGV[2], 'EX', 1800)
return 1`;
const removeFixture = `
local raw = redis.call('GET', KEYS[1])
local index = redis.call('GET', KEYS[2])
if index and index ~= ARGV[1] then return 0 end
if raw then
  local user = cjson.decode(raw)
  if user.id ~= ARGV[1] or user.email ~= ARGV[2] or user.password ~= ARGV[3] then return 0 end
end
redis.call('DEL', KEYS[1], KEYS[2])
return 1`;

async function runFixtures(db, prefix, base) {
  for (const expectMfa of [false, true]) {
    const id = randomUUID();
    const email = id + "@example.invalid";
    const password = randomBytes(24).toString("hex");
    const hash = await bcrypt.hash(password, 12);
    const keys = [prefix + "user:" + id, prefix + "user:email:" + email];
    const profile = JSON.stringify({ id, email, name: "Passkey QA", password: hash });
    assert.equal(await db.eval(createFixture, keys, [profile, id]), 1, "Fixture collision");
    try {
      const mfa = expectMfa ? await enrollAuthenticator(base, email, password, id) : {};
      await verifyPasskeys({ base, email, password, expectMfa, expectedId: id, ...mfa });
    } finally {
      assert.equal(await db.eval(removeFixture, keys, [id, email, hash]), 1, "Fixture ownership changed");
      assert.equal(await db.exists(...keys), 0, "Temporary account cleanup failed");
    }
  }
}

async function main() {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.NEXTAUTH_URL, base);
  assert.equal(process.env.PASSKEY_ORIGIN, base);
  assert.equal(process.env.REDIS_KEY_PREFIX, prefix);
  assert.equal(process.env.UPSTASH_REDIS_REST_URL, redis);
  const db = new Redis({ url: redis, token: process.env.UPSTASH_REDIS_REST_TOKEN });
  await runFixtures(db, prefix, base);
}

module.exports = { runFixtures };
if (require.main === module) main().catch(error => {
  // Never print Playwright call logs, form values or generated credentials.
  console.error("Passkey CI failed", error.name, error.stack?.split("\n").filter(line =>
    /^\s+at .*scripts\/(?:ci-passkeys|staging-passkeys-e2e)\.cjs:\d+/.test(line)).slice(0, 3));
  process.exitCode = 1;
});
