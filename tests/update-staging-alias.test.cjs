const { test } = require("node:test");
const assert = require("node:assert/strict");
const { updateAlias } = require("../scripts/update-staging-alias.cjs");

const alias = "chatplus-git-staging-soumya100s-projects.vercel.app";
const url = "https://chatplus-test.vercel.app";
const env = { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/staging",
  VERCEL_ORG_ID: "team_test", VERCEL_TOKEN: "test", GITHUB_SHA: "abc" };
const preview = { name: "chatplus", id: "dpl_test", url: new URL(url).hostname,
  target: null, readyState: "READY", meta: { githubCommitRef: "staging", githubCommitSha: "abc" } };

test("staging uses the team for both lookup and alias assignment", async () => {
  const paths = [];
  await updateAlias(url, env, async (endpoint, options) => {
    assert.equal(endpoint.origin, "https://api.vercel.com");
    assert.equal(endpoint.searchParams.get("teamId"), env.VERCEL_ORG_ID);
    assert.equal(options.headers.Authorization, "Bearer test");
    paths.push(endpoint.pathname);
    if (paths.length === 1) return Response.json(preview);
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { alias });
    return Response.json({ alias });
  }, () => "abc");
  assert.deepEqual(paths, ["/v13/deployments/chatplus-test.vercel.app", "/v2/deployments/dpl_test/aliases"]);
});

test("PRs and other branches never call the alias API", async () => {
  for (const change of [{ GITHUB_EVENT_NAME: "pull_request" }, { GITHUB_REF: "refs/heads/main" }]) {
    await updateAlias(url, { ...env, ...change }, assert.fail);
  }
});

test("stale push does not update staging", async () => {
  await updateAlias(url, env, async (_, options) => {
    assert.equal(options.body, undefined);
    return Response.json(preview);
  }, () => "newer");
});

test("rejects unexpected URLs and mismatched deployments before assignment", async () => {
  await assert.rejects(updateAlias(url + "/extra", env, assert.fail), /Invalid staging/);
  for (const change of [{ target: "production" }, { name: "other" }, { readyState: "ERROR" },
    { meta: { ...preview.meta, githubCommitSha: "old" } }, { meta: { ...preview.meta, githubCommitRef: "main" } }]) {
    await assert.rejects(updateAlias(url, env, async () => Response.json({ ...preview, ...change }),
      () => "abc"), /Expected a ready/);
  }
});

test("API errors and missing confirmation fail CI", async () => {
  for (const response of [new Response(null, { status: 403 }), Response.json({ alias: "other" })]) {
    await assert.rejects(updateAlias(url, env, async (_, options) =>
      options.body ? response : Response.json(preview), () => "abc"), /HTTP 403|did not confirm/);
  }
});

test("the preview deploy step supplies both Vercel project identifiers", () => {
  const workflow = require("node:fs").readFileSync(
    require("node:path").join(__dirname, "../.github/workflows/chatapp-ci.yml"), "utf8"
  );
  const preview = workflow.split("  deploy-vercel-preview:")[1].split("  deploy-vercel-production:")[0];
  const step = preview.split(/\n      - /).find(part => part.includes("deployment_url=$(vercel deploy"));
  assert.ok(step, "preview deploy step must exist");
  const settings = step.split("        run:")[0].split(/\r?\n/).map(line => line.trim());
  for (const key of ["VERCEL_ORG_ID", "VERCEL_PROJECT_ID", "VERCEL_TOKEN"]) {
    assert.ok(settings.includes(key + ": ${{ secrets." + key + " }}"), "missing preview step secret " + key);
  }
});
