const assert = require("node:assert/strict");
const axe = require("axe-core");
const tags = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];

async function scan(page, label) {
  if (!await page.evaluate(() => Boolean(window.axe?.run))) await page.addScriptTag({ content: axe.source });
  const result = await page.evaluate(async runTags => window.axe.run(document, {
    runOnly: { type: "tag", values: runTags },
  }), tags);
  if (result.violations.length) {
    console.error(label + " accessibility violations:\n" + JSON.stringify(result.violations.map(item => ({
      id: item.id, impact: item.impact, help: item.help,
      nodes: item.nodes.slice(0, 10).map(node => ({ target: node.target, summary: node.failureSummary })),
    })), null, 2));
  }
  if (result.violations.length) return false;
  console.log(label + ": " + result.passes.length + " axe rules passed, 0 violations.");
  return true;
}

async function auditScreens(baseUrl, communityId, ownerPage, moderatorPage) {
  const failed = [];
  async function audit(page, label) {
    if (!await scan(page, label)) failed.push(label);
  }
  {
    const page = ownerPage;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(baseUrl + "/dashboard/communities", { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "Communities", exact: true, level: 1 }).waitFor();
    await audit(page, "Communities list view (mobile)");
    const communityResponse = await page.evaluate(async () => {
      const response = await fetch("/api/community");
      if (!response.ok) throw new Error("Community list endpoint returned HTTP " + response.status);
      return response.json();
    });
    const community = (communityResponse.communities || []).find(item => item.id === communityId);
    assert.ok(community, "Configured community must be visible to the audit account");
    await page.locator("aside button").filter({ hasText: community.name }).first().click();
    await page.getByRole("button", { name: "Overview", exact: true }).click();
    await audit(page, "Community overview (mobile)");
    await page.getByRole("button", { name: "Polls & events", exact: true }).click();
    const activity = page.getByRole("dialog").filter({ has: page.getByText("Community activity", { exact: true }) });
    await activity.waitFor({ state: "attached" });
    await activity.getByPlaceholder("Ask a question", { exact: true }).waitFor();
    await audit(page, "Community activity (mobile)");
    await activity.getByRole("button", { name: "Close", exact: true }).click();
    await activity.waitFor({ state: "detached" });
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
  }
  {
    const page = moderatorPage;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl + "/dashboard/superadmin", { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: /SuperAdmin control center/i }).waitFor();
    await audit(page, "SuperAdmin dashboard (desktop)");

    const overview = await page.evaluate(async () => {
      const response = await fetch("/api/superadmin/overview");
      return response.status;
    });
    if (overview !== 200) console.error("Protected SuperAdmin overview check: expected HTTP 200, received HTTP", overview);
    assert.equal(overview, 200, "allowlisted SuperAdmin must access the protected platform overview");
  }
  assert.deepEqual(failed, [], "Authenticated screens with accessibility violations");
}

module.exports = { auditScreens };
