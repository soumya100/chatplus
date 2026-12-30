const { execFileSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");

const alias = "chatplus-delta.vercel.app";

function mainRevision(env) {
  if (env.GITHUB_REF !== "refs/heads/main" ||
      !["push", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME) ||
      !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA || "")) {
    throw new Error("Expected a production deployment of a pinned main revision");
  }
  return env.GITHUB_SHA;
}

function prepareMain(env, cwd = process.cwd()) {
  const sha = mainRevision(env);
  const git = (...args) => execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();

  if (git("rev-parse", "HEAD") !== sha) throw new Error("Checkout differs from the tested revision");
  // actions/checkout pins a SHA in detached HEAD. Attach only this checkout.
  // Never fetch a newer revision, reset an existing branch or push a ref.
  const local = git("for-each-ref", "--format=%(objectname)", "refs/heads/main");
  if (local && local !== sha) throw new Error("Local main differs from the tested revision");
  if (!local) git("switch", "--create", "main", sha);
  else if (git("branch", "--show-current") !== "main") git("switch", "--no-guess", "main");
  if (git("branch", "--show-current") !== "main" || git("rev-parse", "HEAD") !== sha) {
    throw new Error("Could not preserve the main branch and tested revision for Vercel");
  }
}

async function verifyProduction(env, request = fetch, pause = delay) {
  const sha = mainRevision(env);
  const { VERCEL_TOKEN: token, VERCEL_ORG_ID: team, VERCEL_PROJECT_ID: project } = env;
  if (!token || !team || !project) throw new Error("Missing production deployment settings");
  const url = new URL("https://api.vercel.com/v13/deployments/" + alias);
  url.searchParams.set("teamId", team);
  // The public alias can briefly resolve to the prior release after a deployment.
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await pause(3000);
    const response = await request(url, {
      headers: { Authorization: "Bearer " + token },
      redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (response.status === 404 || response.status >= 500) continue;
    if (!response.ok) throw new Error("Vercel production lookup failed: HTTP " + response.status);
    const data = await response.json();
    if ((data.projectId ?? data.project?.id) !== project || data.target !== "production") {
      throw new Error("Production alias resolved to an unexpected project or environment");
    }
    if (data.readyState === "READY" && data.meta?.githubCommitSha === sha &&
        data.meta.githubCommitRef === "main" && Array.isArray(data.alias) && data.alias.includes(alias)) {
      console.log("Verified ChatPlus production alias and main revision " + sha);
      return;
    }
  }
  throw new Error("Vercel did not confirm the production alias, main branch and tested SHA. Inspect the live deployment before retrying.");
}

module.exports = { prepareMain, verifyProduction };
if (require.main === module) {
  (async () => {
    if (process.argv[2] === "prepare") prepareMain(process.env);
    else if (process.argv[2] === "verify") await verifyProduction(process.env);
    else throw new Error("Expected prepare or verify");
  })().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
