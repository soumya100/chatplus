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
  return {batch,current,approvals,signBatch:value=>pairs.map(({identity:i,privateKey})=>({accountId:i.accountId,deviceId:i.deviceId,signature:sign(null,Buffer.from(contract.legacyMigrationApprovalStatement(value,i.accountId)),privateKey).toString("base64").replace(/=+$/,"")}))};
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


test("challenge wrapper generates its own nonce, checks signatures before Lua and reconciles exact consumption",async t=>{
  const flag="E2EE_LEGACY_MIGRATION_APPROVAL_ENABLED",previous=process.env[flag];
  t.after(()=>{if(previous===undefined)delete process.env[flag];else process.env[flag]=previous;});
  const secretKey="E2EE_LEGACY_INVENTORY_HMAC_KEY",previousSecret=process.env[secretKey];
  t.after(()=>{if(previousSecret===undefined)delete process.env[secretKey];else process.env[secretKey]=previousSecret;});
  process.env[secretKey]="d".repeat(64);
  process.env[flag]="true";
  const {batch,current,signBatch}=fixture(),calls=[];
  const db={eval:async(script,keys,args)=>{calls.push({keys,args});return ["source-snapshot","issue-snapshot"].includes(args[0])?"chatplus-legacy-source-v1:"+JSON.stringify([["fixture","123"],{},"",String(Date.now())]):1;},get:async()=>null};
  const staging=load("staging-cutover-policy");
  const store=load("legacy-migration-challenge-store",{
    "../db":{db},
    "./conversation-policy":load("conversation-policy"),
    "./friendship-generation":load("friendship-generation"),
    "./direct-message-policy":{directRoomFor:(origin,a,b,g,id)=>"!chatplus-direct-"+createHash("sha256").update(JSON.stringify(["chatplus-e2ee-direct-room-v1",origin,...[a,b].sort(),g,id])).digest("hex")+":chatplus.invalid"},
    "./staging-cutover-policy":{stagingCutoverAllowed:(o,a,b)=>staging.stagingCutoverAllowed(o,a,b,env)},
    "./legacy-migration-approval":contract,
    "./legacy-migration-source":{verifyLegacySourceManifest:async(_batch,snapshot)=>{assert.deepEqual(snapshot.left,["fixture","123"]);return [];}},
    "./legacy-migration-approval-policy":{verifyLegacyMigrationApprovals:(b,a,c)=>policy.verifyLegacyMigrationApprovals(b,a,c,Date.now(),env)},
  });
  const {challenge,issuedAt,expiresAt,...candidate}=batch;
  const issued=await store.issueLegacyMigrationChallenge(candidate);
  assert.equal(calls.shift().args[0],"issue-snapshot");
  assert.ok(issued);
  assert.match(issued.challenge,/^[a-f0-9]{32}$/);
  assert.notEqual(issued.challenge,challenge);
  assert.equal(issued.expiresAt-issued.issuedAt,120000);
  assert.equal(calls[0].args[0],"issue");
  assert.equal(calls[0].keys.length,17);
  assert.equal(calls[0].keys[1],load("conversation-policy").conversationPolicyKey("alice--bob"));
  const latest={...current,challenge:issued.challenge};
  const signatures=signBatch(issued);
  assert.equal(await store.consumeLegacyMigrationChallenge(issued,[signatures[0]],latest),false);
  assert.equal(await store.consumeLegacyMigrationChallenge(issued,signatures,{...latest,checkpoint:"0".repeat(64)}),false);
  assert.equal(calls.length,1);
  assert.equal(await store.consumeLegacyMigrationChallenge(issued,[...signatures].reverse(),latest),true);
  assert.equal(calls.splice(1,1)[0].args[0],"source-snapshot");
  assert.equal(calls[1].args[4],signatures[0].signature);
  assert.equal(calls[1].args[6],signatures[1].signature);
  assert.equal(calls[1].args[5],calls[0].args[5]);
  assert.equal(calls[1].args[0],"consume");
  assert.deepEqual(calls[1].keys,calls[0].keys);
  assert.equal(calls[1].args[1],calls[0].args[1]);
  db.get=async()=>null;
  assert.equal(await store.consumeStoredLegacyApprovals(issued,latest),false);
  db.get=async key=>key===calls[0].keys[9]?signatures[0].signature:signatures[1].signature;
  assert.equal(await store.consumeStoredLegacyApprovals(issued,latest),true);
  assert.deepEqual(calls.splice(2),[
    {...calls[0],args:["source-snapshot",calls[0].args[1],"alice","2","",""]},calls[1]]);
  db.get=async()=>calls[0].args[1];
  assert.equal(await store.inspectLegacyMigrationChallenge(issued),"issued");
  db.get=async()=>calls[0].args[1].replace("chatplus-legacy-approval-issued-v1:","chatplus-legacy-approval-consumed-v1:");
  assert.equal(await store.inspectLegacyMigrationChallenge(issued),"consumed");
  assert.equal(await store.inspectLegacyMigrationChallenge({...issued,challenge:"0".repeat(32)}),"unavailable");
  assert.equal(calls.length,2,"inspection never consumes or reissues");
  assert.equal(await store.issueLegacyMigrationChallenge({...candidate,roomId:"!chatplus-direct-"+"0".repeat(64)+":chatplus.invalid"}),null);
  assert.equal(calls.length,2);
});

test("review wrapper only accepts signatures for the current session and server-stored batch",async t=>{
  const flag="E2EE_LEGACY_MIGRATION_APPROVAL_ENABLED",previous=process.env[flag];
  t.after(()=>{if(previous===undefined)delete process.env[flag];else process.env[flag]=previous;});
  const secretKey="E2EE_LEGACY_INVENTORY_HMAC_KEY",previousSecret=process.env[secretKey];
  t.after(()=>{if(previousSecret===undefined)delete process.env[secretKey];else process.env[secretKey]=previousSecret;});
  process.env[secretKey]="d".repeat(64);
  const {batch:fixtureBatch,signBatch}=fixture(),calls=[];
  const batch=contract.legacyMigrationBatchSchema.parse(fixtureBatch);
  const prefix="chatplus-legacy-approval-issued-v1:";
  let stored=prefix+JSON.stringify(batch),status=1;
  const manifest=[{id:"fixture-one",senderId:"alice",receiverId:"bob",text:"fixture",timestamp:now-2000}];
  const left=[JSON.stringify(manifest[0]),String(manifest[0].timestamp)],expected=JSON.stringify([left,[],""]);
  let sourceValid=true;
  const db={get:async()=>stored,eval:async(script,keys,args)=>{calls.push({keys,args});return ["source-snapshot","delivery-snapshot"].includes(args[0])?"chatplus-legacy-source-v1:"+JSON.stringify([left,{},"",String(now)]):status;}};
  const staging=load("staging-cutover-policy");
  const store=load("legacy-migration-challenge-store",{
    "../db":{db},
    "./conversation-policy":load("conversation-policy"),
    "./friendship-generation":load("friendship-generation"),
    "./direct-message-policy":{directRoomFor:(o,a,b,g,id)=>"!chatplus-direct-"+createHash("sha256").update(JSON.stringify(["chatplus-e2ee-direct-room-v1",o,...[a,b].sort(),g,id])).digest("hex")+":chatplus.invalid"},
    "./staging-cutover-policy":{stagingCutoverAllowed:(o,a,b)=>staging.stagingCutoverAllowed(o,a,b,env)},
    "./legacy-migration-approval":contract,
    "./legacy-migration-approval-policy":policy,
    "./legacy-migration-source":{verifyLegacySourceManifest:async(b,s,key)=>{assert.deepEqual(b,batch);assert.deepEqual(s,{generation:batch.generation,left,right:[],watermark:"",outbox:[0,0],issued:false,now});assert.equal(key,"d".repeat(64));if(!sourceValid)throw Error("Source changed");return manifest;}},
  });
  const sig=signBatch(batch);
  const submit=(approval=sig[0],challenge=batch.challenge)=>({challenge,approval});
  const review=(submission,version=2,peer="bob")=>store.reviewLegacyMigrationChallenge(origin,"alice",peer,version,submission);
  delete process.env[flag];
  assert.equal(await review(),null);
  process.env[flag]="true";
  assert.equal(await review(submit(sig[1])),null);
  assert.equal(await review(submit({...sig[0],signature:sig[1].signature})),null);
  assert.equal(await review(submit(sig[0],"0".repeat(32))),null);
  assert.equal(await review(undefined,3),null);
  assert.equal(await review(undefined,2,"mallory"),null);
  assert.equal(calls.length,0);
  const initial=await review();
  assert.deepEqual(initial,{batch,manifest,approvedByMe:false,approvedByPeer:false,executionEnabled:false});
  assert.equal(calls[0].keys.length,17);
  assert.deepEqual(calls[0].args,["source-snapshot",stored,"alice","2","",""]);
  assert.deepEqual(calls[1].args,["review",stored,"alice","2","",expected]);
  status=2;
  assert.deepEqual(await review(submit()),{batch,manifest,approvedByMe:true,approvedByPeer:false,executionEnabled:false});
  assert.deepEqual(calls[3].args,["submit",stored,"alice","2",sig[0].signature,expected]);
  status=4;
  const both=await review();
  assert.equal(both.approvedByPeer,true);
  assert.equal(both.executionEnabled,false);
  assert.equal(JSON.stringify(both).includes(sig[0].signature),false);
  status=0;
  assert.equal(await review(submit()),null);
  sourceValid=false;
  assert.equal(await review(submit()),null);
  assert.equal(calls.at(-1).args[0],"source-snapshot");
  stored=stored.replace("issued","consumed");
  assert.equal(await review(),null);
  assert.equal(calls.length,9);
  const delivery="E2EE_LEGACY_MIGRATION_DELIVERY_ENABLED",prior=process.env[delivery];
  t.after(()=>{if(prior===undefined)delete process.env[delivery];else process.env[delivery]=prior;});
  process.env[delivery]="true";
  sourceValid=true;
  status=4;
  assert.equal(await review(submit()),null);
  assert.equal((await review()).deliveryReady,true);
  assert.deepEqual(calls.slice(-2).map(c=>c.args[0]),["delivery-snapshot","delivery-review"]);
  assert.deepEqual(await store.consumedHistoryMetadata(origin,"alice","bob",2),{batch});
  assert.equal(await store.consumedHistoryMetadata(origin,"alice","bob",3),null);
});
