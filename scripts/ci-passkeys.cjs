const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { Redis } = require("@upstash/redis");
const { request } = require("playwright");
const bcrypt = require("bcryptjs");
const { freshTotp } = require("./staging-passkey-totp.cjs");
const { verifyPasskeys } = require("./staging-passkeys-e2e.cjs");
const { assertCredentialsOrigin } = require("./staging-target.cjs");

const base = "http://localhost:3102";
const prefix = "ci-passkeys:";
const redis = "http://127.0.0.1:8079";

async function enrollAuthenticator(email, password) {
  const client = await request.newContext({ baseURL: base, maxRedirects: 0 });
  try {
    const providers = await client.get("/api/auth/providers");
    await assertCredentialsOrigin(base, { status: providers.status(), json: () => providers.json() });
    const { csrfToken } = await (await client.get("/api/auth/csrf")).json();
    const login = await client.post("/api/auth/callback/credentials", {
      form: { csrfToken, email, password, callbackUrl: base + "/dashboard", json: "true" },
    });
    assert.equal(login.status(), 200);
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

async function main() {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.NEXTAUTH_URL, base);
  assert.equal(process.env.PASSKEY_ORIGIN, base);
  assert.equal(process.env.REDIS_KEY_PREFIX, prefix);
  assert.equal(process.env.UPSTASH_REDIS_REST_URL, redis);
  const db = new Redis({ url: redis, token: process.env.UPSTASH_REDIS_REST_TOKEN });
  for (const expectMfa of [false, true]) {
    const id = randomUUID();
    const email = id + "@example.invalid";
    const password = randomBytes(24).toString("hex");
    await db.set(prefix + "user:" + id, { id, email, name: "Passkey QA", password: await bcrypt.hash(password, 12) });
    await db.set(prefix + "user:email:" + email, id);
    const mfa = expectMfa ? await enrollAuthenticator(email, password) : {};
    await verifyPasskeys({ base, email, password, expectMfa, ...mfa });
  }
}

main().catch(error => {
  // Never print Playwright call logs, form values or generated credentials.
  console.error("Passkey CI failed", error.name, error.stack?.split("\n").filter(line =>
    /^\s+at .*scripts\/(?:ci-passkeys|staging-passkeys-e2e)\.cjs:\d+/.test(line)).slice(0, 3));
  process.exitCode = 1;
});
