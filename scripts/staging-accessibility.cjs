const assert = require("node:assert/strict");

const { chromium } = require("playwright");
const { auditScreens } = require("./authenticated-accessibility.cjs");
const { failureLocation, safeErrorName, browserErrorSummary } = require("./staging-check-failure.cjs");
const { validateStagingOrigin, prepareBrowserContext } = require("./staging-target.cjs");
const baseUrl = validateStagingOrigin();
const email = process.env.CHATAPP_TEST_SUPERADMIN_EMAIL;
const password = process.env.CHATAPP_TEST_SUPERADMIN_PASSWORD;
const communityId = process.env.CHATAPP_TEST_COMMUNITY_ID;
async function login(page, accountEmail, accountPassword) {
  await page.goto(baseUrl + "/login", { waitUntil: "networkidle" });
  assert.equal(new URL(page.url()).origin, baseUrl, "Refusing to enter credentials after a cross-origin redirect");
  await page.locator("#login-email").fill(accountEmail);
  await page.locator("#login-password").fill(accountPassword);
  await page.getByRole("button", { name:"Sign In with Password", exact:true }).click();
  await page.waitForURL(url => url.origin === baseUrl && url.pathname.startsWith("/dashboard"), { timeout: 30000 });
}

async function main() {
  assert.ok(baseUrl, "CHATAPP_STAGING_URL is required");
  assert.ok(email && password, "Dedicated SuperAdmin staging credentials are required");
  assert.ok(communityId, "CHATAPP_TEST_COMMUNITY_ID must identify a dedicated staging community");
  assert.equal(new URL(baseUrl).protocol, "https:", "Staging accessibility checks require HTTPS");
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const pageErrors = [];
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await prepareBrowserContext(context, baseUrl);
    const page = await context.newPage();
    page.on("pageerror", error => pageErrors.push(browserErrorSummary("moderator", error, page.url())));
    const owner = await browser.newContext();
    await prepareBrowserContext(owner, baseUrl);
    const ownerPage = await owner.newPage();
    ownerPage.on("pageerror", error => pageErrors.push(browserErrorSummary("owner", error, ownerPage.url())));
    await login(ownerPage, process.env.CHATAPP_TEST_ADMIN_EMAIL, process.env.CHATAPP_TEST_ADMIN_PASSWORD);
    await login(page, email, password);
    await auditScreens(baseUrl, communityId, ownerPage, page);
    assert.equal(pageErrors.length, 0, "Authenticated admin screens must not throw uncaught browser errors");
  } finally {
    if (pageErrors.length) {
      console.error("Authenticated browser errors:", pageErrors.length, JSON.stringify(pageErrors.slice(0, 10)));
    }
    await browser.close();
  }
}

main().catch(error => {
  console.error("Authenticated staging accessibility audit failed:", safeErrorName(error), failureLocation(error));
  process.exitCode = 1;
});
