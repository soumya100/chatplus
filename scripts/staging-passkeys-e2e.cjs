// Run only against a dedicated, explicitly confirmed staging environment.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { validateStagingOrigin, prepareBrowserContext } = require("./staging-target.cjs");

async function main() {
  const base = validateStagingOrigin();
  const email = process.env.CHATAPP_PASSKEY_TEST_EMAIL;
  const password = process.env.CHATAPP_PASSKEY_TEST_PASSWORD;
  assert.ok(email && password, "Dedicated passkey fixture credentials are required");
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  let credentialId;
  let page;
  let cdp;
  let authenticatorId;
  const name = "E2E passkey " + Date.now();
  const renamed = name + " renamed";
  async function passwordLogin() {
    await page.goto(base + "/login");
    await page.locator("#login-email").fill(email);
    await page.locator('input[type="password"]').fill(password);
    await page.getByRole("button", { name: "Sign In with Password", exact: true }).click();
    await page.waitForURL("**/dashboard**", { timeout: 30000 });
    const response = await context.request.get(base + "/api/auth/session");
    assert.equal(response.status(), 200);
    const session = await response.json();
    assert.ok(session.user?.id && !session.user.mfaPending, "Fixture must have a full session");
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
    await prepareBrowserContext(context, base);
    page = await context.newPage();
    cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    ({ authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true }
    }));
    const accountId = await passwordLogin();
    await page.goto(base + "/dashboard/security");
    await page.getByLabel("Passkey name", { exact: true }).fill(name);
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
    await page.getByRole("button", { name: "Sign in with a passkey", exact: true }).click();
    await page.waitForURL("**/dashboard**", { timeout: 30000 });
    const session = await (await context.request.get(base + "/api/auth/session")).json();
    assert.equal(session.user?.id, accountId);
    assert.ok(!session.user.mfaPending);
    assert.ok((await list()).find(key => key.id === credentialId)?.lastUsedAt, "Successful assertion updates last-used timestamp");
    await page.goto(base + "/dashboard/security");
    await page.getByRole("button", { name: "Revoke " + renamed, exact: true }).click();
    await page.getByRole("button", { name: "Revoke passkey", exact: true }).click();
    await page.getByText("Passkey revoked.", { exact: true }).waitFor({ timeout: 60000 });
    assert.ok(!(await list()).some(key => key.id === credentialId));
    await signOut();
    await page.goto(base + "/login");
    const button = page.getByRole("button", { name: "Sign in with a passkey", exact: true });
    await button.click();
    await page.getByText("Passkey sign-in was cancelled or could not be completed.", { exact: false }).waitFor({ timeout: 30000 });
    const denied = await (await context.request.get(base + "/api/auth/session")).json();
    assert.ok(!denied.user?.id, "Revoked credential must not create a session");
    assert.ok(await button.isEnabled(), "Failed login must restore the login controls");
    console.log("Passkey staging E2E passed: enroll, rename, sign in, last-used, revoke, rejected sign-in.");
  } finally {
    // Best-effort cleanup of only the unique credential created by this run.
    try {
      if (page) {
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
main().catch(error => { console.error("Passkey staging E2E failed:", error.message); process.exitCode = 1; });
