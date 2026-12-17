const assert = require("node:assert/strict");

const { chromium } = require("playwright");
const { auditScreens } = require("./authenticated-accessibility.cjs");
const { validateStagingOrigin, prepareBrowserContext } = require("./staging-target.cjs");
const baseUrl = validateStagingOrigin();
const email = process.env.CHATAPP_TEST_SUPERADMIN_EMAIL;
const password = process.env.CHATAPP_TEST_SUPERADMIN_PASSWORD;
const communityId = process.env.CHATAPP_TEST_COMMUNITY_ID;
async function login(page) {
  await page.goto(baseUrl + "/login", { waitUntil: "networkidle" });
  assert.equal(new URL(page.url()).origin, baseUrl, "Refusing to enter credentials after a cross-origin redirect");
  await page.locator("#login-email").fill(email);
  await page.locator("#login-password").fill(password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(url => url.origin === baseUrl && url.pathname.startsWith("/dashboard"), { timeout: 30000 });
}

async function main() {
  assert.ok(baseUrl, "CHATAPP_STAGING_URL is required");
  assert.ok(email && password, "Dedicated SuperAdmin staging credentials are required");
  assert.ok(communityId, "CHATAPP_TEST_COMMUNITY_ID must identify a dedicated staging community");
  assert.equal(new URL(baseUrl).protocol, "https:", "Staging accessibility checks require HTTPS");
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await prepareBrowserContext(context, baseUrl);
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));

  try {
    await login(page);

    await auditScreens(baseUrl, communityId, page, page);
    assert.deepEqual(pageErrors, [], "Authenticated admin screens must not throw uncaught browser errors");
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error("Authenticated staging accessibility audit failed:", error);
  process.exitCode = 1;
});
