const assert = require("node:assert/strict");
const { Redis } = require("@upstash/redis");
const { configuration } = require("./staging-fixtures.cjs");
const { protectionHeaders, assertCredentialsOrigin } = require("./staging-target.cjs");
const { runFixtures } = require("./ci-passkeys.cjs");

async function main(env) {
  const base = configuration(env);
  const options = () => ({ redirect: "error", headers: protectionHeaders(), signal: AbortSignal.timeout(15000) });
  await assertCredentialsOrigin(base, await fetch(base + "/api/auth/providers", options()));
  const policy = await fetch(base + "/api/auth/passkeys/login", options());
  assert.equal(policy.status, 200);
  assert.equal((await policy.json()).enabled, true, "Staging passkeys are disabled");
  const db = new Redis({ url: env.CHATAPP_E2EE_REDIS_REST_URL, token: env.CHATAPP_FIXTURE_REDIS_TOKEN });
  delete env.CHATAPP_FIXTURE_REDIS_TOKEN;
  await runFixtures(db, "staging:", base);
}

main(process.env).catch(error => {
  // Playwright errors may contain credentials or authenticator codes.
  const frames = error.stack?.split("\n").filter(line =>
    /^\s+at .*scripts\/(?:ci-passkeys|staging-passkeys-e2e|staging-passkey-fixtures)\.cjs:\d+/.test(line));
  console.error("Staging passkey fixtures failed", error.name, frames?.slice(0, 3));
  process.exitCode = 1;
});
