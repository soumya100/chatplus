const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const ts=require("typescript");
const {createHash,generateKeyPairSync,sign}=require("node:crypto");
function load(name,overrides={}){
  const code=ts.transpileModule(fs.readFileSync("src/lib/e2ee/"+name+".ts","utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const mod={exports:{}};
  new Function("require","module","exports",code)(n=>Object.hasOwn(overrides,n)?overrides[n]:require(n),mod,mod.exports);
  return mod.exports;
}
const contract=load("legacy-migration-approval");
const policy=load("legacy-migration-approval-policy",{"./legacy-migration-approval":contract,"./staging-cutover-policy":load("staging-cutover-policy")});
const now=1700000000000;
const origin="https://chatplus-git-staging-soumya100s-projects.vercel.app";
const env={REDIS_KEY_PREFIX:"staging:",VERCEL_ENV:"preview",VERCEL_GIT_COMMIT_REF:"staging",CHATAPP_STAGING_CONFIRMATION:"staging-only",E2EE_STAGING_CUTOVER_PAIR:"alice,bob"};
for(const k of ["E2EE_DEVICE_REGISTRY_ENABLED","E2EE_KEY_DISTRIBUTION_ENABLED","E2EE_DEVICE_EVENTS_ENABLED","E2EE_EXPERIMENTAL_MESSAGES_ENABLED","E2EE_CONSENT_ENABLED","E2EE_DIRECT_CIPHERTEXT_PILOT_ENABLED","E2EE_STAGING_CUTOVER_ENABLED"])env[k]="true";
function fixture(){
  const pairs=["alice","bob"].map((accountId,i)=>{
    const {publicKey,privateKey}=generateKeyPairSync("ed25519");
    return {privateKey,identity:{accountId,deviceId:accountId+"-device",ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,""),curve25519:Buffer.alloc(32,i+1).toString("base64").replace(/=+$/,""),authVersion:i+2}};
  });
  const generation="a".repeat(64),activationId="b".repeat(32);
  const roomId="!chatplus-direct-"+createHash("sha256").update(JSON.stringify(["chatplus-e2ee-direct-room-v1",origin,"alice","bob",generation,activationId])).digest("hex")+":chatplus.invalid";
  const batch={origin,participants:pairs.map(p=>p.identity),generation,activationId,roomId,migrationId:"c".repeat(32),checkpoint:"d".repeat(64),manifestDigest:"e".repeat(64),messageCount:2,challenge:"f".repeat(32),issuedAt:now-1000,expiresAt:now+60000};
  const current={...batch,participants:pairs.map(({identity:i})=>({accountId:i.accountId,authVersion:i.authVersion,devices:[{deviceId:i.deviceId,ed25519:i.ed25519,curve25519:i.curve25519,revokedAt:null}]}))};
  const approvals=pairs.map(({identity:i,privateKey})=>({accountId:i.accountId,deviceId:i.deviceId,signature:sign(null,Buffer.from(contract.legacyMigrationApprovalStatement(batch,i.accountId)),privateKey).toString("base64").replace(/=+$/,"")}));
  return {batch,current,approvals};
}
test("both current participants must independently sign the same scoped migration batch",()=>{
  const {batch,current,approvals}=fixture();
  const check=(b=batch,a=approvals,c=current,n=now,e=env)=>policy.verifyLegacyMigrationApprovals(b,a,c,n,e);
  assert.equal(check(),true);
  assert.equal(check(batch,[...approvals].reverse()),true);
  assert.equal(check(batch,[approvals[0]]),false);
  assert.equal(check(batch,[approvals[0],approvals[0]]),false);
  assert.equal(check(batch,[{...approvals[0],signature:approvals[1].signature},approvals[1]]),false);
  for(const field of ["checkpoint","manifestDigest","generation","migrationId","activationId","challenge"]){
    const changed={...batch,[field]:"0".repeat(batch[field].length)};
    assert.equal(check(changed,approvals,{...current,[field]:changed[field]}),false);
    assert.equal(check(batch,approvals,{...current,[field]:changed[field]}),false);
  }
  assert.equal(check({...batch,messageCount:3},approvals,{...current,messageCount:3}),false);
  assert.equal(check(batch,approvals,current,batch.expiresAt),false);
  assert.equal(check(batch,approvals,current,batch.issuedAt-1),false);
  assert.equal(check(batch,approvals,current,now,{...env,REDIS_KEY_PREFIX:""}),false);
  assert.equal(check(batch,approvals,current,now,{...env,E2EE_STAGING_CUTOVER_PAIR:"alice,carol"}),false);
});
test("approval verification rejects revoked, changed, extra and duplicate devices or accounts",()=>{
  const {batch,current,approvals}=fixture();
  for(const mutate of [
    c=>c.participants[0].authVersion++,
    c=>c.participants[0].devices[0].revokedAt=now,
    c=>c.participants[0].devices[0].deviceId="replacement-device",
    c=>c.participants[0].devices.push({...c.participants[0].devices[0],deviceId:"second-device"}),
    c=>c.participants[1].accountId="alice",
    c=>c.participants[0].devices[0].curve25519=c.participants[1].devices[0].curve25519,
  ]){
    const c=structuredClone(current);mutate(c);
    assert.equal(policy.verifyLegacyMigrationApprovals(batch,approvals,c,now,env),false);
  }
  assert.throws(()=>contract.legacyMigrationApprovalStatement(batch,"mallory"));
  assert.throws(()=>contract.legacyMigrationApprovalStatement({...batch,expiresAt:batch.issuedAt+120001},"alice"));
});
