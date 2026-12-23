const test = require("node:test");
const assert = require("node:assert/strict");
const {validateStagingOrigin,protectionHeaders,assertCredentialsOrigin,prepareBrowserContext,COMMUNITY_ORIGIN}=require("../scripts/staging-target.cjs");
const env={CHATAPP_STAGING_URL:COMMUNITY_ORIGIN,CHATAPP_STAGING_CONFIRMATION:"staging-only",GITHUB_REF_NAME:"feat/community-experience-v2"};

test("staging target accepts only the selected release branch's stable preview",()=>{
  assert.equal(validateStagingOrigin(env),COMMUNITY_ORIGIN);
  for(const url of ["https://chatplus-delta.vercel.app","https://evil.example","http://"+new URL(COMMUNITY_ORIGIN).hostname,COMMUNITY_ORIGIN+"/login",COMMUNITY_ORIGIN+"?key=value",COMMUNITY_ORIGIN+"#fragment","https://user@"+new URL(COMMUNITY_ORIGIN).hostname,COMMUNITY_ORIGIN+".evil.example"]){
    assert.throws(()=>validateStagingOrigin({...env,CHATAPP_STAGING_URL:url}));
  }
  assert.throws(()=>validateStagingOrigin({...env,CHATAPP_STAGING_CONFIRMATION:""}));
  assert.throws(()=>validateStagingOrigin({...env,GITHUB_REF_NAME:"main"}));
});

test("staging target verifies credential callback independently of Google OAuth",async()=>{
  const response=callback=>({status:200,json:async()=>({credentials:{callbackUrl:callback},google:{callbackUrl:"https://unconfigured.example"}})});
  await assert.doesNotReject(assertCredentialsOrigin(COMMUNITY_ORIGIN,response(COMMUNITY_ORIGIN+"/api/auth/callback/credentials")));
  await assert.rejects(assertCredentialsOrigin(COMMUNITY_ORIGIN,response("https://other-preview.vercel.app/api/auth/callback/credentials")));
  await assert.rejects(assertCredentialsOrigin(COMMUNITY_ORIGIN,{status:401,json:async()=>({})}));
});

test("staging protection remains optional and credentials are not emitted",()=>{
  assert.deepEqual(protectionHeaders({}),{});
  const headers=protectionHeaders({VERCEL_AUTOMATION_BYPASS_SECRET:"fixture-only"});
  assert.equal(headers["x-vercel-protection-bypass"],"fixture-only");
  assert.equal(headers["x-vercel-set-bypass-cookie"],undefined);
});

test("staging browser sets a cookie once and never follows a redirect with the secret", async () => {
  const calls = [];
  const context = { request: { get: async (url, options) => {
    calls.push({ url, options });
    if (calls.length === 1) return { status: () => 307, headers: () => ({location: "https://other.example"}) };
    return { status: () => 200, json: async () => ({
      credentials: { callbackUrl: COMMUNITY_ORIGIN + "/api/auth/callback/credentials" }
    }) };
  } } };
  const config = { ...env, VERCEL_AUTOMATION_BYPASS_SECRET: "fixture-only" };
  await assert.rejects(prepareBrowserContext(context, "https://other.example", config));
  assert.equal(calls.length, 0);
  await prepareBrowserContext(context, COMMUNITY_ORIGIN, config);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.url, COMMUNITY_ORIGIN + "/api/auth/providers");
    assert.equal(call.options.maxRedirects, 0);
  }
  assert.equal(calls[0].options.headers["x-vercel-set-bypass-cookie"], "true");
  assert.equal(calls[0].options.headers["x-vercel-protection-bypass"], "fixture-only");
  assert.equal(calls[1].options.headers, undefined);
});

test("staging browser fails closed when protection still redirects or denies access", async () => {
  for (const status of [307, 401, 403]) {
    const request = { get: async () => ({ status: () => status }) };
    await assert.rejects(prepareBrowserContext({ request }, COMMUNITY_ORIGIN,
      { ...env, VERCEL_AUTOMATION_BYPASS_SECRET: "fixture-only" }));
  }
});
