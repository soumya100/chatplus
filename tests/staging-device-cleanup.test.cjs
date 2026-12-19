const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ensureFixtures } = require("../scripts/staging-e2ee-messages.cjs");

function setup() {
  const suffix = "a".repeat(32);
  const env = {
    GITHUB_ACTIONS:"true", GITHUB_EVENT_NAME:"workflow_dispatch", GITHUB_REPOSITORY:"soumya100/chatplus",
    GITHUB_REF:"refs/heads/staging", CHATAPP_E2EE_REDIS_PREFIX:"staging:",
    CHATAPP_TEST_SUPERADMIN_EMAIL:"qa-superadmin-"+suffix+"@example.invalid"
  };
  const posts = [];
  const response = body => ({ status:()=>200, json:async()=>body });
  const now = Date.now();
  const base = "https://staging.example.invalid";
  function actor(role) {
    const id = role.toLowerCase();
    env["CHATAPP_TEST_E2EE_"+role+"_ID"] = id;
    env["CHATAPP_TEST_E2EE_"+role+"_EMAIL"] = env["CHATAPP_E2EE_"+role+"_EMAIL"] = "qa-"+id+"-"+suffix+"@example.invalid";
    const devices = [{deviceId:"device_"+id,createdAt:now-3600000,revokedAt:null,
      name:"QA E2EE 63407bb8-6430-4900-bdbc-c8816364acdd "+role[0]}];
    const request = {
      get:async()=>response({accountId:id,experimentalMessagesEnabled:true,encryptionActive:false,devices}),
      post:async(url,options)=>{
        posts.push(options.data.deviceId);
        assert.equal(url,base+"/api/e2ee/devices");
        assert.equal(options.maxRedirects,0);
        assert.equal(options.headers.origin,base);
        assert.equal(options.data.action,"revoke");
        devices[0].revokedAt=now;
        return response({success:true});
      }
    };
    return {id,context:{request},devices};
  }
  const a=actor("ALICE"), b=actor("BOB");
  return {a,b,env,posts,run:()=>ensureFixtures(a,b,base,env,now)};
}

test("only prior managed QA devices are revoked and repeated setup is read only",async()=>{
  const {run,posts}=setup();
  await run();
  await run();
  assert.deepEqual(posts,["device_alice","device_bob"]);
});
test("empty unmanaged registries remain usable",async()=>{
  const {run,a,b,posts,env}=setup();
  a.devices.length=b.devices.length=0;
  delete env.GITHUB_ACTIONS;
  await run();
  assert.deepEqual(posts,[]);
});
for(const [reason,change] of Object.entries({
  branch:({env})=>env.GITHUB_REF="refs/heads/main",
  owner:({env})=>delete env.CHATAPP_TEST_E2EE_BOB_ID,
  email:({env})=>env.CHATAPP_E2EE_BOB_EMAIL="other@example.invalid",
  namespace:({env})=>env.CHATAPP_E2EE_REDIS_PREFIX="other:",
  foreign:({b})=>b.devices[0].name="Personal device",
  swapped:({a,b})=>b.devices[0].name=a.devices[0].name,
  recent:({b})=>b.devices[0].createdAt=Date.now(),
  malformed:({b})=>delete b.devices[0].revokedAt,
  ambiguous:({b})=>b.devices.push({...b.devices[0]}),
  exhausted:({b})=>{while(b.devices.length<63)b.devices.push({revokedAt:1});}
}))test("refuses both mutations before cleanup: "+reason,async()=>{
  const state=setup();
  change(state);
  await assert.rejects(state.run);
  assert.deepEqual(state.posts,[]);
});
test("successful POST still requires persisted revocation",async()=>{
  const {a,run}=setup();
  a.context.request.post=async()=>({status:()=>200,json:async()=>({success:true})});
  await assert.rejects(run,/not persisted/);
});
