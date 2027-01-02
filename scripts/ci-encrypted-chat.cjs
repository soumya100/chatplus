const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const bcrypt = require("bcryptjs");
const { Redis } = require("@upstash/redis");
const { runLocalJourney } = require("./staging-e2ee-messages.cjs");
const { assertCredentialsOrigin } = require("./staging-target.cjs");

async function main(scenario) {
  const direct = scenario === "cutover";
  const prefix = direct ? "staging:" : "ci-passkeys:";
  const pair = direct ? process.env.CHATAPP_DISPOSABLE_CI_PAIR.split(",") : [];
  if (direct) {
    assert.equal(pair.length, 2);
    assert.ok(pair.every(id => /^[a-f0-9]{32}$/.test(id)) && pair[0] !== pair[1]);
  }
  const url = "http://127.0.0.1:8079";
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.REDIS_KEY_PREFIX, prefix);
  assert.equal(process.env.UPSTASH_REDIS_REST_URL, url);
  assert.equal(process.env.NEXTAUTH_URL, "http://localhost:3102");
  const db = new Redis({ url, token: process.env.UPSTASH_REDIS_REST_TOKEN });
  const accounts = {};
  const pageErrors = new Set();
  for (const role of ["ALICE", "BOB", "OUTSIDER"]) {
    const id = pair.shift() || randomUUID();
    const email = id + "@example.invalid";
    const password = randomBytes(24).toString("hex");
    accounts[role] = { id, email, password };
    await db.set(prefix + "user:" + id, { id, email, name: role, password: await bcrypt.hash(password, 12) });
    await db.set(prefix + "user:email:" + email, id);
  }
  const { ALICE, BOB } = accounts;
  await db.sadd(prefix + "user:" + ALICE.id + ":friends", BOB.id);
  await db.sadd(prefix + "user:" + BOB.id + ":friends", ALICE.id);

  // Start with a legacy friendship so the UI must initialize the generation.
  async function authenticate(browser, base, role) {
    const { email, password, id } = accounts[role];
    const context = await browser.newContext({ serviceWorkers: "block" });
    await context.route("**/*", route => new URL(route.request().url()).origin === base
      ? route.continue() : route.abort());
    await context.routeWebSocket("**/*", socket => socket.close());
    // Cover every page, including reopened profiles and secondary tabs.
    // Keep exception text and browser stack traces out of CI logs.
    context.on("page", tab => tab.on("pageerror", () => pageErrors.add(role)));
    const page = await context.newPage();
    // Exercise sender enrollment, verification and encrypted retries on a phone-sized page.
    if (role === "ALICE") await page.setViewportSize({ width: 360, height: 640 });
    page.on("response", response => {
      const path = new URL(response.url()).pathname;
      if (path.startsWith("/api/e2ee/") && !response.ok()) {
        console.log("Encryption API status", role, response.status(), /^\/api\/e2ee\/[a-z-]+$/.test(path) ? path : "other");
      }
    });
    const providers = await context.request.get(base + "/api/auth/providers", { maxRedirects: 0 });
    await assertCredentialsOrigin(base, { status: providers.status(), json: () => providers.json() });
    const { csrfToken } = await (await context.request.get(base + "/api/auth/csrf")).json();
    const login = await context.request.post(base + "/api/auth/callback/credentials", {
      form: { csrfToken, email, password, callbackUrl: base + "/dashboard", json: "true" },
      maxRedirects: 0,
    });
    assert.equal(login.status(), 200);
    const session = await (await context.request.get(base + "/api/auth/session")).json();
    assert.ok(session.user?.id === id && !session.user.mfaPending && !session.user.isSuperAdmin);
    return { context, page, id };
  }
  await runLocalJourney({ hget: (key, field) => db.hget(key, field) }, authenticate, scenario);
  if (pageErrors.size) {
    console.error("Uncaught browser exception in fixture", scenario, [...pageErrors].join(", "));
    throw new Error("Encrypted chat browser journey had uncaught exceptions");
  }
}

// Use source locations only. Playwright logs can contain private test material.
function report(scenario, error) {
  console.error("Encrypted chat CI failed", scenario, error.name, error.stack?.split("\n").filter(line =>
    /^\s+at .*scripts\/(?:ci-encrypted-chat|staging-e2ee-messages)\.cjs:\d+/.test(line)).slice(0, 4));
  process.exitCode = 1;
}

// Use fresh accounts for each scenario so a SAS failure cannot mask a message failure.
(async () => {
  for (const scenario of process.argv[2] === "--disposable-direct" ? ["cutover"] : ["messages", "sas", "preparation"]) {
    try {
      await main(scenario);
    } catch (error) {
      report(scenario, error);
    }
  }
})();
