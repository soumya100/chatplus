const assert = require("node:assert/strict");
const { safeErrorName } = require("./staging-check-failure.cjs");

// Wait for the SessionProvider's browser request, not first paint. A
// server-rendered form can accept fills before React attaches its handlers.
function matchesResponse(response, page, endpoint, method) {
  const request = response.request();
  return response.url() === endpoint && request.method() === method &&
    request.frame() === page.mainFrame();
}

async function signInFixture(page, context, { base, role, email, password, expectedId, timeout = 60000 }, report = console.error) {
  assert.ok(["ALICE", "BOB", "OUTSIDER"].includes(role), "Unknown E2EE fixture role");
  assert.ok(email && password, "Missing fixture credentials");
  let phase = "hydrate";
  let callbackStatus = "not-observed";
  try {
    const [initialSession] = await Promise.all([
      page.waitForResponse(response => matchesResponse(response, page, base + "/api/auth/session", "GET"), { timeout }),
      page.goto(base + "/login", { waitUntil: "domcontentloaded", timeout }),
    ]);
    assert.equal(initialSession.status(), 200, "Initial browser session endpoint must respond");
    const initial = await initialSession.json();
    assert.ok(!initial.user?.id && !initial.user?.mfaPending, "Fixture browser must begin signed out");

    phase = "origin";
    const current = new URL(page.url());
    assert.ok(current.origin === base && current.pathname === "/login", "Refusing credentials outside the approved login page");
    phase = "fill";
    const emailField = page.locator("#login-email");
    const passwordField = page.locator("#login-password");
    await emailField.fill(email, { timeout });
    await passwordField.fill(password, { timeout });
    // Avoid assertion diffs containing actual credentials.
    assert.ok(await emailField.inputValue() === email && await passwordField.inputValue() === password,
      "Fixture credential inputs did not retain their values");

    phase = "credential-callback";
    const [callback] = await Promise.all([
      page.waitForResponse(response => matchesResponse(response, page, base + "/api/auth/callback/credentials", "POST"), { timeout }),
      page.getByRole("button", { name: "Sign In with Password", exact: true }).click({ timeout }),
    ]);
    callbackStatus = callback.status();
    assert.equal(callbackStatus, 200, "Browser credential callback must succeed");
    const result = await callback.json();
    assert.ok(typeof result.url === "string", "Credential callback missing redirect result");
    const destination = new URL(result.url, base);
    assert.ok(destination.origin === base && !destination.searchParams.has("error"),
      "Credential callback rejected sign-in or returned an unexpected origin");

    phase = "dashboard";
    await page.waitForURL(url => url.origin === base &&
      (url.pathname === "/dashboard" || url.pathname.startsWith("/dashboard/")), { timeout });

    phase = "session";
    const sessionResponse = await context.request.get(base + "/api/auth/session", { maxRedirects: 0 });
    assert.equal(sessionResponse.status(), 200, "Authenticated fixture session endpoint must respond");
    const session = await sessionResponse.json();
    assert.ok(session.user?.id && !session.user.mfaPending, "Fixture must have a complete authenticated session");
    if (expectedId) assert.ok(session.user.id === expectedId, "Authenticated fixture identity mismatch");
    return { context, page, id: session.user.id };
  } catch (error) {
    // Only fixed roles/phases, HTTP status and allowlisted error names. Never
    // print callback bodies, URL values, assertion operands or Playwright logs.
    report("Staging E2EE fixture sign-in failed", role, phase, "callback HTTP", callbackStatus, safeErrorName(error));
    throw error;
  }
}
module.exports = { signInFixture, matchesResponse };
