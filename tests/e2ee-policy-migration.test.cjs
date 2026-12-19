const test=require("node:test");
const assert=require("node:assert/strict");
const {createHash}=require("node:crypto");
const {target,plan,run}=require("../scripts/migrate-staging-e2ee-policy.cjs");
const env={CHATAPP_STAGING_CONFIRMATION:"staging-only",CHATAPP_STAGING_URL:"https://chatplus-git-staging-soumya100s-projects.vercel.app",
  REDIS_KEY_PREFIX:"staging:",GITHUB_REF_NAME:"staging",VERCEL_ENV:"preview",VERCEL_GIT_COMMIT_REF:"staging",E2EE_STAGING_CUTOVER_PAIR:"bob,alice"};
const scope=target(env),generation="a".repeat(64),activationId="b".repeat(32);
const roomId="!chatplus-direct-"+createHash("sha256").update(JSON.stringify(["chatplus-e2ee-direct-room-v1",scope.origin,"alice","bob",generation,activationId])).digest("hex")+":chatplus.invalid";
const policy={version:1,mode:"encrypted-direct",participants:["alice","bob"],generation,activationId,roomId,activatedAt:Date.now()-1000};
const raw="chatplus-e2ee-direct-v1:"+JSON.stringify(policy);
test("offline policy migration plan accepts only the exact staging pair and preserves the opaque payload",()=>{
  const p=plan(raw,scope);
  assert.equal(p.after,"chatplus-e2ee-direct-v2:"+JSON.stringify(policy));
  assert.equal(plan(p.after,scope).confirmation,p.confirmation);
  assert.equal(p.keys.length,9);
  assert.ok(p.keys.every(k=>k.startsWith("staging:")));
  for(const change of [{REDIS_KEY_PREFIX:""},{GITHUB_REF_NAME:"main"},{VERCEL_ENV:"production"},{E2EE_STAGING_CUTOVER_PAIR:"alice,alice"},{CHATAPP_STAGING_URL:"https://other.example"}])assert.throws(()=>target({...env,...change}));
  for(const change of [{participants:["alice","carol"]},{generation:"c".repeat(64)},{activationId:"d".repeat(32)},{activatedAt:Date.now()+60000},{unknown:true}])assert.throws(()=>plan("chatplus-e2ee-direct-v1:"+JSON.stringify({...policy,...change}),scope));
  assert.throws(()=>plan("reserved",scope));
});
test("dry-run is default and apply needs exact confirmation plus quiescence",async()=>{
  const p=plan(raw,scope),calls=[];
  const redis={get:async()=>raw,eval:async(script,keys,args)=>{calls.push({keys,args});return args[6]==="inspect"?"eligible":"migrated";}};
  assert.equal((await run(env,redis)).state,"eligible");
  await assert.rejects(run({...env,E2EE_POLICY_MIGRATION_APPLY:"true"},redis));
  await assert.rejects(run({...env,E2EE_POLICY_MIGRATION_APPLY:"true",E2EE_POLICY_MIGRATION_CONFIRM:p.confirmation},redis));
  assert.equal(calls.length,1);
  const confirmed={...env,E2EE_POLICY_MIGRATION_APPLY:"true",E2EE_POLICY_MIGRATION_CONFIRM:p.confirmation,E2EE_POLICY_MIGRATION_QUIESCED:"confirmed-disposable-pair"};
  assert.equal((await run(confirmed,redis)).state,"migrated");
  assert.equal(calls[1].args[6],"apply");
  assert.deepEqual(calls[1].keys,p.keys);
  assert.equal((await run(confirmed,{get:async()=>p.after,eval:async()=>"already-v2"})).state,"already-v2");
  await assert.rejects(run(confirmed,{get:async()=>raw,eval:async()=>"blocked"}));
});

test("unindexed recovery is a separate explicit opt-in and passes exact room scope",async()=>{
  const p=plan(raw,scope),calls=[];
  const redis={get:async()=>raw,eval:async(script,keys,args)=>{calls.push(args);return args[6]==="inspect"?"eligible-unindexed":args[6]==="apply-unindexed"?"migrated":"blocked";}};
  assert.equal((await run(env,redis)).state,"eligible-unindexed");
  const confirmed={...env,E2EE_POLICY_MIGRATION_APPLY:"true",E2EE_POLICY_MIGRATION_CONFIRM:p.confirmation,E2EE_POLICY_MIGRATION_QUIESCED:"confirmed-disposable-pair"};
  await assert.rejects(run(confirmed,redis));
  assert.equal((await run({...confirmed,E2EE_POLICY_MIGRATION_RECOVER_UNINDEXED:"true"},redis)).state,"migrated");
  assert.deepEqual(calls[2].slice(6),["apply-unindexed",roomId,activationId]);
  await assert.rejects(run({...env,E2EE_POLICY_MIGRATION_APPLY:"true",E2EE_POLICY_MIGRATION_RECOVER_UNINDEXED:"true"},redis));
});
