// The CLI accepts only the configured staging origin. CI uses isolated synthetic accounts.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { totpAt, freshTotp, invalidTotp } = require("./staging-passkey-totp.cjs");
const { validateStagingOrigin, prepareBrowserContext } = require("./staging-target.cjs");

async function main() {
  const base = validateStagingOrigin();
  const email = process.env.CHATAPP_PASSKEY_TEST_EMAIL;
  const password = process.env.CHATAPP_PASSKEY_TEST_PASSWORD;
  assert.ok(email && password, "Dedicated passkey fixture credentials are required");
  const expectMfa = process.env.CHATAPP_PASSKEY_EXPECT_MFA === "true";
  const totpSecret = process.env.CHATAPP_PASSKEY_TEST_TOTP_SECRET;
  return verifyPasskeys({ base, email, password, expectMfa, totpSecret });
}

async function verifyPasskeys({ base, email, password, expectMfa, totpSecret, expectedId, lastCounter = -1 }) {
  if (expectMfa) {
    assert.ok(totpSecret, "Dedicated MFA fixture requires an authenticator secret");
    totpAt(totpSecret, 1); // Validate the fixture configuration without logging it.
  }
  let needsCleanup = false;
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  let credentialId;
  let page;
  let cdp;
  let authenticatorId;
  const name = "E2E passkey " + Date.now();
  const renamed = name + " renamed";
  async function readSession() {
    const response = await context.request.get(base + "/api/auth/session");
    assert.equal(response.status(), 200);
    return response.json();
  }
  async function assertPending() {
    await page.getByRole("heading", { name: "Verify it's you", exact: true }).waitFor({ timeout: 30000 });
    const session = await readSession();
    assert.equal(session.user?.mfaPending, true, "MFA-enabled fixture must require a second factor");
    assert.ok(!session.user?.id && !session.user?.isSuperAdmin, "Pending session must not expose an authenticated identity");
    const protectedApi = await context.request.get(base + "/api/auth/passkeys");
    assert.equal(protectedApi.status(), 401, "MFA-pending session cannot access passkey settings");
    const dashboard = await context.request.get(base + "/dashboard", { maxRedirects: 0 });
    assert.ok([302, 303, 307, 308].includes(dashboard.status()), "MFA-pending dashboard request must redirect");
    assert.ok(new URL(dashboard.headers().location, base).pathname === "/login");
  }
  async function completeMfa(checkInvalid = false) {
    await assertPending();
    const input = page.locator("#mfa-code");
    const submit = page.getByRole("button", { name: "Verify and continue", exact: true });
    if (checkInvalid) {
      await input.fill(invalidTotp(totpSecret));
      await submit.click();
      await page.getByText("That code could not be verified.", { exact: false }).waitFor({ timeout: 15000 });
      await assertPending();
    }
    const next = await freshTotp(totpSecret, lastCounter);
    lastCounter = next.counter;
    await input.fill(next.code);
    await submit.click();
    await page.waitForURL("**/dashboard**", { timeout: 30000 });
  }
  async function passwordLogin() {
    await page.goto(base + "/login");
    assert.equal(new URL(page.url()).origin, base);
    await page.locator("#login-email").fill(email);
    await page.locator('input[type="password"]').fill(password);
    await page.getByRole("button", { name: "Sign In with Password", exact: true }).click();
    if (expectMfa) await completeMfa();
    else await page.waitForURL("**/dashboard**", { timeout: 30000 });
    const session = await readSession();
    assert.ok(session.user?.id && !session.user.mfaPending, "Fixture must have a full session");
    if (expectedId) assert.ok(session.user.id === expectedId, "Unexpected passkey account");
    return session.user.id;
  }
  async function signOut() {
    // Use NextAuth's CSRF-protected sign-out endpoint, retaining the virtual device.
    const csrf = await context.request.get(base + "/api/auth/csrf");
    const { csrfToken } = await csrf.json();
    assert.ok(csrfToken);
    await context.request.post(base + "/api/auth/signout", {
      form: { csrfToken, callbackUrl: base + "/login", json: "true" },
      maxRedirects: 0
    });
    const session = await (await context.request.get(base + "/api/auth/session")).json();
    assert.ok(!session.user?.id, "Sign-out must remove the session");
  }
  async function list() {
    const res = await context.request.get(base + "/api/auth/passkeys");
    assert.equal(res.status(), 200);
    const body = await res.json();
    assert.equal(body.enabled, true, "Passkeys must be enabled at the stable staging origin");
    return body.passkeys;
  }
  try {
    if (base === "http://localhost:3102") {
      assert.equal(process.env.GITHUB_ACTIONS, "true");
      await context.route("**/*", route => new URL(route.request().url()).origin === base
        ? route.continue() : route.abort());
      await context.routeWebSocket("**/*", socket => socket.close());
    } else {
      assert.equal(base, validateStagingOrigin());
      await prepareBrowserContext(context, base);
    }
    page = await context.newPage();
    cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    ({ authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true }
    }));
    const accountId = await passwordLogin();
    const security = await context.request.get(base + "/api/auth/totp");
    assert.equal(security.status(), 200);
    assert.equal((await security.json()).twoFactorEnabled, expectMfa, "Fixture MFA state must match the selected journey");
    await page.goto(base + "/dashboard/security");
    await page.getByLabel("Passkey name", { exact: true }).fill(name);
    needsCleanup = true;
    await page.getByRole("button", { name: "Add passkey", exact: true }).click();
    await page.getByText("Passkey added.", { exact: true }).waitFor({ timeout: 60000 });
    const saved = (await list()).find(key => key.name === name);
    assert.ok(saved, "Registration must persist a credential");
    credentialId = saved.id;
    await page.getByRole("button", { name: "Rename " + name, exact: true }).click();
    await page.getByLabel("New passkey name", { exact: true }).fill(renamed);
    await page.getByRole("button", { name: "Save name", exact: true }).click();
    await page.getByText("Passkey renamed.", { exact: true }).waitFor({ timeout: 60000 });
    assert.ok((await list()).some(key => key.id === credentialId && key.name === renamed));
    await signOut();
    await page.goto(base + "/login");
    let verifiedAssertion;
    const captureAssertion = request => {
      if (new URL(request.url()).pathname !== "/api/auth/passkeys/login" || request.method() !== "POST") return;
      const payload = request.postDataJSON();
      if (payload?.action === "verify") verifiedAssertion = payload;
    };
    page.on("request", captureAssertion);
    await page.getByRole("button", { name: "Sign in with a passkey", exact: true }).click();
    if (expectMfa) await completeMfa(true);
    else await page.waitForURL("**/dashboard**", { timeout: 30000 });
    page.off("request", captureAssertion);
    assert.ok(verifiedAssertion, "Browser must submit a WebAuthn assertion");
    const session = await readSession();
    assert.equal(session.user?.id, accountId);
    assert.ok(!session.user.mfaPending);
    assert.ok((await list()).find(key => key.id === credentialId)?.lastUsedAt, "Successful assertion updates last-used timestamp");
    // Replay while the credential is still registered, so revocation cannot
    // accidentally make this challenge-replay assertion pass.
    const replay = await context.request.post(base + "/api/auth/passkeys/login", {
      headers: { origin: base }, data: verifiedAssertion,
    });
    assert.equal(replay.status(), 400, "Previously verified WebAuthn challenge must not be reusable");
    assert.equal((await readSession()).user?.id, accountId);
    await page.goto(base + "/dashboard/security");
    await page.getByRole("button", { name: "Revoke " + renamed, exact: true }).click();
    await page.getByRole("button", { name: "Revoke passkey", exact: true }).click();
    await page.getByText("Passkey revoked.", { exact: true }).waitFor({ timeout: 60000 });
    assert.ok(!(await list()).some(key => key.id === credentialId));
    needsCleanup = false;
    await signOut();
    await page.goto(base + "/login");
    const button = page.getByRole("button", { name: "Sign in with a passkey", exact: true });
    await button.click();
    await page.getByText("Passkey sign-in was cancelled or could not be completed.", { exact: false }).waitFor({ timeout: 30000 });
    const denied = await (await context.request.get(base + "/api/auth/session")).json();
    assert.ok(!denied.user?.id, "Revoked credential must not create a session");
    assert.ok(await button.isEnabled(), "Failed login must restore the login controls");
    console.log("Passkey E2E passed: enroll, rename, sign in, last-used, replay rejection, revoke, rejected sign-in; MFA " + (expectMfa ? "enforced" : "disabled fixture") + ".");
  } finally {
    // Best-effort cleanup of only the unique credential created by this run.
    try {
      if (page && needsCleanup) {
        await signOut();
        await passwordLogin();
        const keys = await list();
        const created = keys.find(key => key.name === name || key.name === renamed);
        if (created) {
          const res = await context.request.post(base + "/api/auth/passkeys", {
            headers: { origin: base },
            data: { action: "revoke", id: created.id }
          });
          assert.equal(res.status(), 200, "Fixture credential cleanup failed");
        }
        await signOut();
      }
    } finally {
      if (cdp && authenticatorId) await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId }).catch(() => {});
      await browser.close();
    }
  }
}
// Playwright error call logs can contain typed credentials and TOTP values.
module.exports = { verifyPasskeys };
if (require.main === module) main().catch(error => {
  console.error("Passkey staging E2E failed:", error.name);
  process.exitCode = 1;
});
