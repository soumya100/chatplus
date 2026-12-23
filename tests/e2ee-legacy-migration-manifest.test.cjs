const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const ts=require("typescript");
const {createHash}=require("node:crypto");
function load(name,overrides={}){
  const code=ts.transpileModule(fs.readFileSync("src/lib/e2ee/"+name+".ts","utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const mod={exports:{}};
  new Function("require","module","exports",code)(n=>Object.hasOwn(overrides,n)?overrides[n]:require(n),mod,mod.exports);
  return mod.exports;
}
const approval=load("legacy-migration-approval"),payload=load("legacy-migration-contract");
const manifest=load("legacy-migration-manifest",{"./legacy-migration-approval":approval,"./legacy-migration-contract":payload});
const source=load("legacy-migration-source",{"./legacy-migration-approval":approval,"./legacy-migration-contract":payload,"./legacy-migration-manifest":manifest});
const inventory=require("../scripts/audit-staging-legacy-history.cjs");
const now=1700000000000,origin="https://chatplus-git-staging-soumya100s-projects.vercel.app",generation="a".repeat(64),activationId="b".repeat(32),secret="d".repeat(64);
const roomId="!chatplus-direct-"+createHash("sha256").update(JSON.stringify(["chatplus-e2ee-direct-room-v1",origin,"alice","bob",generation,activationId])).digest("hex")+":chatplus.invalid";
const participants=["alice","bob"].map((accountId,i)=>({accountId,deviceId:accountId+"-device",ed25519:Buffer.alloc(32,i+1).toString("base64").replace(/=+$/,""),curve25519:Buffer.alloc(32,i+3).toString("base64").replace(/=+$/,""),authVersion:2+i}));
const scope={origin,participants,generation,activationId,roomId,migrationId:"c".repeat(32)};
const a={id:"one",senderId:"alice",receiverId:"bob",text:"  exact original  ",timestamp:now-2000};
const b={id:"two",senderId:"bob",receiverId:"alice",text:"second",timestamp:now-2000};
const row=m=>[JSON.stringify(m),String(m.timestamp)];
const snapshot={generation,left:[...row(b),...row(a)],right:row(a),outbox:[0,0],watermark:"",issued:false,now};
function batchFor(p){return {...scope,checkpoint:p.checkpoint,manifestDigest:p.manifestDigest,messageCount:p.messageCount,challenge:"e".repeat(32),issuedAt:now-1000,expiresAt:now+1000};}
test("manifest matches exact legacy inventory HMAC and preserves every unique original text",async()=>{
  const p=await source.prepareLegacySourceManifest(scope,snapshot,secret);
  const old=inventory.summarize([1,generation,snapshot.left,snapshot.right,0,0,"",String(now)],{origin,pair:["alice","bob"]},secret);
  assert.equal(p.checkpoint,old.checkpoint);
  assert.equal(p.messageCount,2);
  const verified=await source.verifyLegacySourceManifest(batchFor(p),snapshot,secret);
  assert.deepEqual(verified,[a,b]);
  assert.deepEqual(await manifest.verifyLegacyManifest(batchFor(p),[b,a],now),[a,b]);
  assert.equal(verified[0].text,"  exact original  ");
  assert.equal(await manifest.legacyManifestDigest({...scope,checkpoint:p.checkpoint},[b,a],now),p.manifestDigest);
});
test("manifest refuses omissions, tampering, scope substitution, expiry and changed source",async()=>{
  const p=await source.prepareLegacySourceManifest(scope,snapshot,secret),batch=batchFor(p);
  for(const rows of [[a],[a,a],[a,{...b,text:"modified"}],[a,{...b,receiverId:"mallory"}],[a,{...b,timestamp:now+1}],[a,{...b,extra:true}]])
    await assert.rejects(manifest.verifyLegacyManifest(batch,rows,now));
  await assert.rejects(manifest.verifyLegacyManifest({...batch,messageCount:1},[a,b],now));
  await assert.rejects(manifest.verifyLegacyManifest(batch,[a,b],batch.expiresAt));
  await assert.rejects(manifest.verifyLegacyManifest({...batch,checkpoint:"0".repeat(64)},[a,b],now));
  await assert.rejects(source.verifyLegacySourceManifest(batch,{...snapshot,right:[]},secret));
  await assert.rejects(source.verifyLegacySourceManifest(batch,snapshot,"0".repeat(64)));
  await assert.rejects(source.verifyLegacySourceManifest(batch,{...snapshot,generation:"0".repeat(64)},secret));
});
test("source blocks unsupported records, ambiguous duplicates and undrained state",async()=>{
  for(const changed of [{...a,mediaUrl:"https://fixture.invalid"},{...a,replyTo:{id:"two"}},{...a,isEdited:true},{...a,expiresAt:now+1},{...a,text:"x".repeat(501)},{...a,text:" "},{...a,receiverId:"mallory"}])
    await assert.rejects(source.prepareLegacySourceManifest(scope,{...snapshot,right:row(changed)},secret));
  for(const changed of [{...snapshot,right:row({...a,text:"conflict"})},{...snapshot,outbox:[0,1]},{...snapshot,issued:true},{...snapshot,watermark:String(now+1)},{...snapshot,watermark:"invalid"},{...snapshot,left:[JSON.stringify(a),"1"]},{...snapshot,left:["not json","1"]},{...snapshot,left:[],right:[]},{...snapshot,left:Array(258).fill("x")}])
    await assert.rejects(source.prepareLegacySourceManifest(scope,changed,secret));
});


test("browser review binds the exact transcript to both pinned devices and the active room",async()=>{
  const batch=batchFor(await source.prepareLegacySourceManifest(scope,snapshot,secret));
  const raw={batch,manifest:[b,a],approvedByMe:false,approvedByPeer:true,executionEnabled:false};
  const context={origin,generation,activationId,roomId,self:participants[1],peer:participants[0]};
  const review=(response=raw,local=context,clock=()=>now)=>manifest.verifyLegacyReviewResponse(response,local,clock);
  const result=await review();
  assert.deepEqual(result.manifest,[a,b]);
  assert.notEqual(result.manifest[0],a);
  assert.equal(result.approvedByPeer,true);
  assert.equal(result.executionEnabled,false);
  for(const field of ["origin","generation","activationId","roomId"])
    await assert.rejects(review(raw,{...context,[field]:"changed"}),/scope/);
  for(const side of ["self","peer"])
    for(const field of ["accountId","deviceId","curve25519","ed25519","authVersion"])
      await assert.rejects(review(raw,{...context,[side]:{...context[side],[field]:field==="authVersion"?9:"changed"}}),/identity/);
  await assert.rejects(review({...raw,manifest:[{...a,text:a.text.trim()},b]}),/mismatch/);
  for(const patch of [{executionEnabled:true},{approvedByMe:1},{unexpected:true}])
    await assert.rejects(review({...raw,...patch}),/Invalid migration review/);
  for(const end of [now-1,batch.expiresAt,NaN]){
    const times=[now,end];
    await assert.rejects(review(raw,context,()=>times.shift()),/expired/);
  }
});


test("pilot review signs only the confirmed challenge and validates the returned receipt",async()=>{
  const file=fs.readFileSync("src/lib/e2ee/browser-enrollment.ts","utf8");
  const start=file.indexOf('import {legacyMigrationApprovalStatement,');
  assert.ok(start>=0);
  const code=ts.transpileModule(file.slice(start),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const batch=batchFor(await source.prepareLegacySourceManifest(scope,snapshot,secret));
  const raw={batch,manifest:[a,b],approvedByMe:false,approvedByPeer:false,executionEnabled:false};
  let fresh=raw,receipt={...raw,approvedByMe:true};
  const requests=[],signed=[];
  const machine={sign:async statement=>{
    signed.push(statement);
    return {getSignature:()=>({toBase64:()=>"mock-device-signature"})};
  }};
  const modules={
    "./legacy-migration-approval":approval,
    "./legacy-migration-contract":payload,
    "./legacy-migration-manifest":{verifyLegacyReviewResponse:(r,c)=>manifest.verifyLegacyReviewResponse(r,c,()=>now)},
    "@matrix-org/matrix-sdk-crypto-wasm":{UserId:class {},DeviceKeyId:class {},RoomId:class {}},
  };
  const env={
    assertOlmClaimSettled:async()=>{},recipientSnapshot:rows=>rows,
    journalRead:async()=>({sessionId:participants[0].curve25519}),directPending:async()=>undefined,
    experimentalComposerState:()=>({kind:"ready"}),directRotationNeeded:()=>false,journalWrite:async()=>{},
    EXPERIMENTAL_MESSAGE_RETENTION_MS:60000,hex:bytes=>Buffer.from(bytes).toString("hex"),
    megolmCiphertextSchema:{parse:v=>v},sha256Text:async()=>"2".repeat(64),directMessageIdentity:()=>"",
    require:name=>modules[name],exports:{},location:{origin},document:{hidden:false},Date:{now:()=>now},
    withRegisteredBrowser:(_,fn)=>fn("scope",participants[0],[{revokedAt:null}],machine,2),
    queryPeer:async()=>({devices:[{...participants[1],comparison:"matched"}],context:{generation}}),
    activeDirectRoomContext:async()=>({generation,roomId}),
    fetch:async(_,options)=>{
      const body=JSON.parse(options.body);
      requests.push(body);
      return {ok:true,json:async()=>body.action==="review"?fresh:receipt};
    },
  };
  let stored,answer;
  const lookups=[];
  env.directReceiptSchema={parse:value=>value};
  env.directCiphertextRequest=async(...args)=>{
    lookups.push([args[6],args[7]]);
    if(args[6]==="send"){
      assert.equal(stored.state,"pending");
      assert.deepEqual(args[7].content,stored.content);
      assert.equal(JSON.stringify(args[7]).includes(a.text),false);
      return {eventId:args[7].eventId,sequence:7,duplicate:false};
    }
    return answer;
  };
  env.journal=async(binding,operation)=>{
    if(operation.kind==="read"&&!stored)return undefined;
    stored=payload.migrationTransition(binding,stored,operation);
    return stored;
  };
  env.bindings=async()=>[binding];
  new Function(...Object.keys(env),code+"\nupdateMigrationJournal=journal; migrationBindings=bindings;")(...Object.values(env));
  const run=confirmed=>env.exports.reviewPilotHistory("alice","bob",activationId,new AbortController().signal,confirmed);
  const reviewed=await run();
  assert.deepEqual(requests,[{action:"review",peerAccountId:"bob"}]);
  assert.equal(signed.length,0);
  fresh={...raw,batch:{...batch,challenge:"f".repeat(32)}};
  await assert.rejects(run(reviewed),/Review changed/);
  assert.equal(signed.length,0);
  fresh=raw;
  assert.equal((await run(reviewed)).approvedByMe,true);
  assert.deepEqual(signed,[approval.legacyMigrationApprovalStatement(batch,"alice")]);
  assert.equal(requests.at(-1).challenge,batch.challenge);
  assert.equal(requests.at(-1).approval.deviceId,participants[0].deviceId);
  receipt={...receipt,batch:{...batch,challenge:"f".repeat(32)}};
  await assert.rejects(run(reviewed),/not confirmed/);

  const check=(id=a.id)=>env.exports.reconcilePilotHistory("alice","bob",activationId,reviewed,id,new AbortController().signal);
  await assert.rejects(check(b.id),/author/);
  assert.equal(await check(),"missing");
  const {eventId}=await payload.prepareLegacyMigrationPayload({origin,actor:"alice",peer:"bob",generation,activationId,roomId,
    migrationId:batch.migrationId,checkpoint:batch.checkpoint},a,now);
  const device=participants[0],token="1".repeat(32),fingerprint="2".repeat(64);
  const binding={eventId,checkpoint:batch.checkpoint,manifestDigest:batch.manifestDigest,deviceId:device.deviceId,senderKey:device.curve25519};
  stored=payload.migrationTransition(binding,undefined,{kind:"reserve",token});
  assert.equal(await check(),"reserved");
  assert.equal(lookups.length,0);
  const content={algorithm:"m.megolm.v1.aes-sha2",device_id:device.deviceId,sender_key:device.curve25519,session_id:device.curve25519,ciphertext:"YWJj"};
  stored=payload.migrationTransition(binding,stored,{kind:"stage",token,content,fingerprint});
  answer={state:"unknown",eventId};
  assert.equal(await check(),"pending");
  assert.deepEqual(stored.content,content);
  answer={state:"accepted",eventId,sequence:7,fingerprint:"3".repeat(64)};
  await assert.rejects(check(),/mismatch/);
  assert.deepEqual(stored.content,content);
  answer.fingerprint=fingerprint;
  assert.equal(await check(),"accepted");
  assert.equal("content" in stored,false);
  assert.equal(await check(),"accepted");
  assert.deepEqual(lookups,Array(3).fill(["receipt",{eventId,fingerprint}]));

  const deliver=value=>env.exports.deliverPilotHistory("alice","bob",activationId,value,a.id,new AbortController().signal);
  await assert.rejects(deliver(reviewed),/unavailable/);
  const approved={...raw,approvedByMe:true,approvedByPeer:true,deliveryReady:true};
  await assert.rejects(deliver(approved),/changed/);
  fresh=approved;
  stored=undefined;
  let encrypted=0;
  machine.encryptRoomEvent=async(_,type,body)=>{
    assert.equal(stored.state,"reserved");
    assert.equal(type,payload.LEGACY_MIGRATION_EVENT_TYPE);
    assert.equal(JSON.parse(body).body,a.text);
    encrypted++;
    return JSON.stringify(content);
  };
  answer={state:"unknown",eventId};
  assert.equal(await deliver(approved),"pending");
  answer={state:"accepted",eventId,sequence:7,fingerprint};
  assert.equal(await deliver(approved),"accepted");
  assert.equal(await deliver(approved),"accepted");
  assert.equal(encrypted,1);
  assert.equal(lookups.filter(([action])=>action==="send").length,1);

  // The approval window has closed. Only the consumed batch metadata
  // and signed receipt endpoint may be used, including after a reload.
  env.Date.now=()=>batch.expiresAt+60000;
  receipt={batch};
  requests.length=0;
  lookups.length=0;
  const recover=()=>env.exports.recoverPilotReceipts("alice","bob",activationId,new AbortController().signal);
  stored=payload.migrationTransition(binding,undefined,{kind:"reserve",token});
  assert.equal((await recover()).reserved,1);
  assert.equal(lookups.length,0);
  stored=payload.migrationTransition(binding,stored,{kind:"stage",token,content,fingerprint});
  answer={state:"unknown",eventId};
  assert.equal((await recover()).pending,1);
  assert.deepEqual(stored.content,content);
  receipt={batch:{...batch,activationId:"0".repeat(32)}};
  await assert.rejects(recover(),/context changed/);
  receipt={batch};
  answer={state:"accepted",eventId,sequence:7,fingerprint};
  assert.equal((await recover()).accepted,1);
  assert.equal((await recover()).accepted,1);
  assert.equal("content" in stored,false);
  assert.deepEqual(lookups,Array(2).fill(["receipt",{eventId,fingerprint}]));
  assert.ok(requests.every(body=>body.action==="metadata"&&body.peerAccountId==="bob"));
  assert.equal(encrypted,1);
});
