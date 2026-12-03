const test = require("node:test");
const assert = require("node:assert/strict");
const {validateStagingOrigin,protectionHeaders,assertCredentialsOrigin,COMMUNITY_ORIGIN}=require("../scripts/staging-target.cjs");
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
  assert.equal(headers["x-vercel-set-bypass-cookie"],"true");
});
