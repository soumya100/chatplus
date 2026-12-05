const assert = require("node:assert/strict");

const { chromium } = require("playwright");
const axe = require("axe-core");
const { validateStagingOrigin, prepareBrowserContext } = require("./staging-target.cjs");
const baseUrl = validateStagingOrigin();
const email = process.env.CHATAPP_TEST_SUPERADMIN_EMAIL;
const password = process.env.CHATAPP_TEST_SUPERADMIN_PASSWORD;
const communityId = process.env.CHATAPP_TEST_COMMUNITY_ID;
const tags = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];

async function audit(page, label) {
  await page.addScriptTag({ content: axe.source });
  const result = await page.evaluate(async runTags => window.axe.run(document, {
    runOnly: { type: "tag", values: runTags },
  }), tags);
  if (result.violations.length) {
    console.error(label + " accessibility violations:\n" + JSON.stringify(result.violations.map(item => ({
      id: item.id, impact: item.impact, help: item.help,
      nodes: item.nodes.slice(0, 10).map(node => ({ target: node.target, summary: node.failureSummary })),
    })), null, 2));
  }
  assert.equal(result.violations.length, 0, label + " must pass WCAG 2.2 AA and axe best-practice rules");
  console.log(label + ": " + result.passes.length + " axe rules passed, 0 violations.");
}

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

    await page.goto(baseUrl + "/dashboard/communities", { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "Communities" }).waitFor();
    await audit(page, "Communities list view (mobile)");
    const communityResponse = await page.evaluate(async () => {
      const response = await fetch("/api/community");
      if (!response.ok) throw new Error("Community list endpoint returned HTTP " + response.status);
      return response.json();
    });
    const community = (communityResponse.communities || []).find(item => item.id === communityId);
    assert.ok(community, "Configured staging community must be visible to the SuperAdmin");
    await page.locator("aside button").filter({ hasText: community.name }).first().click();
      await page.getByRole("button", { name: "Overview", exact: true }).click();
      await audit(page, "Community overview (mobile)");
      await page.getByRole("button", { name: "Polls & events", exact: true }).click();
      await page.getByRole("dialog", { name: "Community activity" }).waitFor();
      await audit(page, "Community activity (mobile)");
      await page.getByRole("button", { name: "Close", exact: true }).click();
      const navigation = page.getByRole("navigation", { name: "Community sections" });
      for (const section of ["Announcements", "Polls", "Events", "Groups"]) {
        await navigation.getByRole("button", { name: section, exact: true }).click();
        if (section === "Polls" || section === "Events") await page.getByRole("region", {name:"Community "+section.toLowerCase()}).waitFor();
        await audit(page, "Community "+section.toLowerCase()+" (mobile)");
      }
      const createGroupButton = page.getByRole("button", { name: "Create group", exact: true }).first();
      if (await createGroupButton.count()) {
        await createGroupButton.click();
        await audit(page, "Community create-group form (mobile)");
        await page.getByRole("button", { name: "Cancel" }).click();
      }
      await navigation.getByRole("button", { name: "Members", exact: true }).click();
      await audit(page, "Community members (mobile)");

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl + "/dashboard/superadmin", { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: /SuperAdmin control center/i }).waitFor();
    await audit(page, "SuperAdmin dashboard (desktop)");

    const overview = await page.evaluate(async () => {
      const response = await fetch("/api/superadmin/overview");
      return response.status;
    });
    assert.equal(overview, 200, "allowlisted SuperAdmin must access the protected platform overview");

    assert.deepEqual(pageErrors, [], "Authenticated admin screens must not throw uncaught browser errors");
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error("Authenticated staging accessibility audit failed:", error);
  process.exitCode = 1;
});
