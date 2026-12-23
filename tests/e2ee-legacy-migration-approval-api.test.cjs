const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const ts=require("typescript");
function load(file,overrides={}){
  const code=ts.transpileModule(fs.readFileSync(file,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const mod={exports:{}};
  new Function("require","module","exports",code)(n=>Object.hasOwn(overrides,n)?overrides[n]:require(n),mod,mod.exports);
  return mod.exports;
}
const origin="https://chatplus-git-staging-soumya100s-projects.vercel.app",url=origin+"/api/e2ee/legacy-migration-approval";
const contract=load("src/lib/e2ee/legacy-migration-approval.ts");
const staging=load("src/lib/e2ee/staging-cutover-policy.ts");
const env={REDIS_KEY_PREFIX:"staging:",VERCEL_ENV:"preview",VERCEL_GIT_COMMIT_REF:"staging",CHATAPP_STAGING_CONFIRMATION:"staging-only",E2EE_STAGING_CUTOVER_PAIR:"alice,bob"};
for(const k of ["E2EE_DEVICE_REGISTRY_ENABLED","E2EE_KEY_DISTRIBUTION_ENABLED","E2EE_DEVICE_EVENTS_ENABLED","E2EE_EXPERIMENTAL_MESSAGES_ENABLED","E2EE_CONSENT_ENABLED","E2EE_DIRECT_CIPHERTEXT_PILOT_ENABLED","E2EE_STAGING_CUTOVER_ENABLED"])env[k]="true";
test("approval API is default-off, session-bound, staging-only and limits approval to the current participant",async t=>{
  const flag="E2EE_LEGACY_MIGRATION_APPROVAL_ENABLED",before=process.env[flag];
  t.after(()=>{if(before===undefined)delete process.env[flag];else process.env[flag]=before;});
  let session={user:{id:"alice",authVersion:2,mfaPending:false}},recent=true,limited=false,result={approvedByMe:true,approvedByPeer:false,executionEnabled:false};
  const calls=[];
  const route=load("src/app/api/e2ee/legacy-migration-approval/route.ts",{
    "next-auth":{getServerSession:async()=>session},"@/lib/auth":{authOptions:{}},
    "@/lib/ratelimit":{rateLimit:async()=>({success:!limited})},
    "@/lib/e2ee/device-policy":{deviceRegistryOrigin:()=>origin,recentDeviceSession:()=>recent},
    "@/lib/e2ee/staging-cutover-policy":{stagingCutoverAllowed:(o,a,p)=>staging.stagingCutoverAllowed(o,a,p,env)},
    "@/lib/e2ee/legacy-migration-approval":contract,
    "@/lib/e2ee/legacy-migration-challenge-store":{consumedHistoryMetadata:async(...args)=>{calls.push(args);return {batch:{messageCount:2}};},reviewLegacyMigrationChallenge:async(...args)=>{calls.push(args);return result;}},
  });
  const review={action:"review",peerAccountId:"bob"};
  const approve={action:"approve",peerAccountId:"bob",challenge:"a".repeat(32),approval:{accountId:"alice",deviceId:"alice-device",signature:"A".repeat(86)}};
  const request=(body=review,source=origin,target=url,contentType="application/json")=>new Request(target,{method:"POST",headers:{origin:source,"content-type":contentType},body:JSON.stringify(body)});
  delete process.env[flag];
  assert.equal((await route.POST(request())).status,403);
  process.env[flag]="true";
  session=null;assert.equal((await route.POST(request())).status,401);
  session={user:{id:"alice",authVersion:2,mfaPending:true}};assert.equal((await route.POST(request())).status,401);
  session.user.mfaPending=false;
  recent=false;assert.equal((await route.POST(request())).status,403);recent=true;
  assert.equal((await route.POST(request(review,"https://evil.invalid"))).status,403);
  assert.equal((await route.POST(request(review,origin,"https://evil.invalid/api"))).status,403);
  limited=true;assert.equal((await route.POST(request())).status,429);limited=false;
  assert.equal((await route.POST(request({...review,peerAccountId:"mallory"}))).status,403);
  assert.equal((await route.POST(request({...approve,approval:{...approve.approval,accountId:"bob"}}))).status,403);
  assert.equal((await route.POST(request({...review,action:"consume"}))).status,400);
  assert.equal((await route.POST(request({...review,extra:"x".repeat(5000)}))).status,400);
  assert.equal((await route.POST(request(review,origin,url,"text/plain"))).status,400);
  assert.equal(calls.length,0);
  const response=await route.POST(request());
  assert.equal(response.status,200);
  assert.equal(response.headers.get("cache-control"),"private, no-store");
  assert.deepEqual(await response.json(),result);
  assert.deepEqual(calls[0],[origin,"alice","bob",2,undefined]);
  assert.equal((await route.POST(request(approve))).status,200);
  assert.deepEqual(calls[1],[origin,"alice","bob",2,{challenge:approve.challenge,approval:approve.approval}]);
  const metadata=await route.POST(request({...review,action:"metadata"}));
  assert.deepEqual(await metadata.json(),{batch:{messageCount:2}});
  assert.deepEqual(calls[2],[origin,"alice","bob",2]);
  assert.equal(metadata.headers.get("cache-control"),"private, no-store");
  result=null;assert.equal((await route.POST(request())).status,409);
});
