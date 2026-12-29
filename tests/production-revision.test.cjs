const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { prepareMain, verifyProduction } = require("../scripts/production-revision.cjs");

const sha = "a".repeat(40);
const env = {
  GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_SHA: sha,
  VERCEL_TOKEN: "fixture", VERCEL_ORG_ID: "team_fixture", VERCEL_PROJECT_ID: "prj_fixture",
};
const deployment = {
  projectId: env.VERCEL_PROJECT_ID, target: "production", readyState: "READY",
  alias: ["chatplus-delta.vercel.app"], meta: { githubCommitRef: "main", githubCommitSha: sha },
};
const noWait = async () => {};

function repository(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "chatplus-revision-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "-b", "fixture");
  git("-c", "user.email=test@example.invalid", "-c", "user.name=Fixture",
      "commit", "--no-gpg-sign", "--allow-empty", "-m", "tested revision");
  git("switch", "--detach");
  return { cwd, git, revision: git("rev-parse", "HEAD") };
}

test("both production paths preserve main between pinned checkout and remote head check, then verify the deployment", () => {
  for (const [name, job] of [["chatapp-ci", "deploy-vercel-production"], ["deploy-production", "deploy"]]) {
    const source = fs.readFileSync(path.join(__dirname, "../.github/workflows/" + name + ".yml"), "utf8");
    const body = source.split("\n  " + job + ":\n")[1];
    let previous = -1;
    for (const text of ["ref: ${{ github.sha }}", "node scripts/production-revision.cjs prepare",
      "git/ref/heads/main", "vercel deploy --yes --prod", "node scripts/production-revision.cjs verify"]) {
      const index = body.indexOf(text);
      assert.ok(index > previous, name + " missing or out of order: " + text);
      previous = index;
    }
    assert.equal(source.split("production-revision.cjs prepare").length, 2);
    assert.equal(source.split("production-revision.cjs verify").length, 2);
  }
});

test("detached checkout becomes local main without changing the SHA on push or recovery", t => {
  const { cwd, git, revision } = repository(t);
  for (const event of ["push", "workflow_dispatch"]) {
    git("switch", "--detach");
    assert.equal(git("branch", "--show-current"), "");
    prepareMain({ ...env, GITHUB_EVENT_NAME: event, GITHUB_SHA: revision }, cwd);
    assert.equal(git("branch", "--show-current"), "main");
    assert.equal(git("rev-parse", "HEAD"), revision);
  }
});

test("rejects wrong ref, event, SHA and a conflicting local main without moving the checkout", t => {
  const { cwd, git, revision } = repository(t);
  for (const change of [{ GITHUB_REF: "refs/heads/staging" }, { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_SHA: "HEAD" }, { GITHUB_SHA: sha }]) {
    assert.throws(() => prepareMain({ ...env, GITHUB_SHA: revision, ...change }, cwd));
    assert.equal(git("branch", "--show-current"), "");
  }
  git("branch", "main", revision);
  git("-c", "user.email=test@example.invalid", "-c", "user.name=Fixture",
      "commit", "--no-gpg-sign", "--allow-empty", "-m", "later revision");
  const newer = git("rev-parse", "HEAD");
  assert.throws(() => prepareMain({ ...env, GITHUB_SHA: newer }, cwd), /Local main/);
  assert.equal(git("rev-parse", "main"), revision);
  assert.equal(git("rev-parse", "HEAD"), newer);
});

test("allows alias propagation, then confirms the correct production deployment", async () => {
  let attempts = 0;
  await verifyProduction(env, async (url, options) => {
    assert.equal(url.origin, "https://api.vercel.com");
    assert.equal(url.pathname, "/v13/deployments/chatplus-delta.vercel.app");
    assert.equal(url.searchParams.get("teamId"), env.VERCEL_ORG_ID);
    assert.equal(options.redirect, "error");
    if (++attempts === 1) return new Response(null, { status: 404 });
    if (attempts === 2) return Response.json({ ...deployment, meta: { ...deployment.meta, githubCommitSha: "old" } });
    return Response.json({ ...deployment, projectId: undefined, project: { id: env.VERCEL_PROJECT_ID } });
  }, noWait);
  assert.equal(attempts, 3);
});

test("a different deployment, detached HEAD or missing metadata cannot pass verification", async () => {
  for (const change of [{ projectId: "other" }, { target: null }, { readyState: "ERROR" },
    { alias: [] }, { meta: undefined }, { meta: { ...deployment.meta, githubCommitRef: "HEAD" } },
    { meta: { ...deployment.meta, githubCommitSha: "b".repeat(40) } }]) {
    await assert.rejects(verifyProduction(env, async () => Response.json({ ...deployment, ...change }), noWait),
      /unexpected project|did not confirm/);
  }
  await assert.rejects(verifyProduction(env, async () => new Response(null, { status: 403 }), noWait), /HTTP 403/);
  await assert.rejects(verifyProduction({ ...env, VERCEL_TOKEN: "" }), /Missing production/);
});
