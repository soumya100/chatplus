const assert = require("node:assert/strict");

// Never send test credentials to an arbitrary URL supplied via workflow inputs.
const COMMUNITY_ORIGIN = "https://chatplus-git-feat-community-experience-v2-soumya100s-projects.vercel.app";

function validateStagingOrigin(env = process.env) {
  assert.equal(env.CHATAPP_STAGING_CONFIRMATION,"staging-only","Confirm isolated staging before accessing fixtures");
  const url = new URL(env.CHATAPP_STAGING_URL || "");
  assert.equal(url.protocol,"https:");
  assert.equal(url.username+url.password+url.search+url.hash,"","Staging URL must be a bare HTTPS origin");
  assert.equal(url.pathname,"/","Staging URL must be a bare origin");
  assert.ok(!url.port,"Staging must use standard HTTPS");
  assert.ok(!/^(main|production)$/i.test(env.GITHUB_REF_NAME||""),"Do not run against a production branch");
  if (env.GITHUB_REF_NAME === "feat/community-experience-v2") {
    assert.equal(url.origin,COMMUNITY_ORIGIN,"Community release validation must target the stable branch preview alias");
  } else {
    assert.equal(url.hostname,"chatplus-git-staging-soumya100s-projects.vercel.app","Use the dedicated staging branch alias");
  }
  return url.origin;
}

function protectionHeaders(env = process.env) {
  const secret = env.VERCEL_AUTOMATION_BYPASS_SECRET;
  return secret ? {"x-vercel-protection-bypass":secret} : {};
}

async function assertCredentialsOrigin(base, response) {
  assert.equal(response.status,200,"Preview providers endpoint must respond; verify deployment protection access");
  const providers = await response.json();
  assert.equal(providers.credentials?.callbackUrl,base+"/api/auth/callback/credentials","Credentials callback must belong to the selected staging origin");
}

async function prepareBrowserContext(context, base, env = process.env) {
  assert.equal(base, validateStagingOrigin(env));
  const endpoint = base + "/api/auth/providers";
  const headers = protectionHeaders(env);
  if (env.VERCEL_AUTOMATION_BYPASS_SECRET) {
    // Vercel may set the cookie on a redirect. Never forward the header or
    // follow Location. Playwright persists Set-Cookie in this context's jar.
    const bootstrap = await context.request.get(endpoint, {
      headers: { ...headers, "x-vercel-set-bypass-cookie": "true" },
      maxRedirects: 0
    });
    assert.ok([200, 302, 303, 307, 308].includes(bootstrap.status()), "Preview cookie setup failed");
  }
  const response = await context.request.get(endpoint, { maxRedirects: 0 });
  await assertCredentialsOrigin(base, { status: response.status(), json: () => response.json() });
}

module.exports={validateStagingOrigin,protectionHeaders,assertCredentialsOrigin,prepareBrowserContext,COMMUNITY_ORIGIN};
