const { execFileSync } = require("node:child_process");

const alias = "chatplus-git-staging-soumya100s-projects.vercel.app";
const ref = "refs/heads/staging";

function stagingHead() {
  const result = execFileSync("git", ["ls-remote", "--exit-code", "origin", ref], {
    encoding: "utf8",
  });
  return result.split(/\s+/)[0];
}

async function updateAlias(url, env, request = fetch, head = stagingHead) {
  if (env.GITHUB_EVENT_NAME !== "push" || env.GITHUB_REF !== ref) return;
  const { VERCEL_ORG_ID: team, VERCEL_TOKEN: token, GITHUB_SHA: sha } = env;
  if (!team || !token || !sha || !/^https:\/\/[a-zA-Z0-9-]+\.vercel\.app\/?$/.test(url)) {
    throw new Error("Invalid staging deployment URL or missing deployment settings");
  }

  async function api(path, options = {}) {
    const endpoint = new URL(path, "https://api.vercel.com");
    endpoint.searchParams.set("teamId", team);
    const response = await request(endpoint, {
      ...options,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error("Vercel " + path.split("/")[1] + " request failed: HTTP " + response.status);
    return response.json();
  }

  const host = new URL(url).hostname;
  const deployment = await api("/v13/deployments/" + host);
  if (deployment.name !== "chatplus" || deployment.url !== host ||
      !/^dpl_[a-zA-Z0-9]+$/.test(deployment.id) || deployment.readyState !== "READY" ||
      deployment.target !== null || deployment.meta?.githubCommitRef !== "staging" ||
      deployment.meta.githubCommitSha !== sha) {
    throw new Error("Expected a ready ChatPlus staging preview for this commit");
  }

  if (head() !== sha) {
    console.log("Staging has advanced. Skipping alias update.");
    return;
  }
  const result = await api("/v2/deployments/" + deployment.id + "/aliases", {
    method: "POST",
    body: JSON.stringify({ alias }),
  });
  if (result.alias !== alias || result.error) throw new Error("Vercel did not confirm the staging alias");
  console.log("Updated staging alias for " + sha);
}

module.exports = { updateAlias };
if (require.main === module) {
  updateAlias(process.argv[2], process.env).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
