const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const ts=require("typescript");
const {generateKeyPairSync,sign}=require("node:crypto");
function load(path,overrides={}){
  const code=ts.transpileModule(fs.readFileSync(path,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const mod={exports:{}};
  new Function("require","module","exports",code)(name=>Object.hasOwn(overrides,name)?overrides[name]:require(name),mod,mod.exports);
  return mod.exports;
}
const m=load("src/lib/e2ee/message-contract.ts");
const c=load("src/lib/e2ee/direct-message-contract.ts",{"./message-contract":m});
const p=load("src/lib/e2ee/direct-message-policy.ts",{"./message-contract":m,"./direct-message-contract":c});
const ep=load("src/lib/e2ee/message-policy.ts",{"./message-contract":m});
test("direct policy is specific to origin, pair, generation and activation",()=>{
  const origin="https://fixture.example",generation="a".repeat(64),activationId="b".repeat(32),now=Date.now();
  const roomId=p.directRoomFor(origin,"alice","bob",generation,activationId);
  const policy={version:1,mode:"encrypted-direct",participants:["alice","bob"],generation,activationId,roomId,activatedAt:now};
  const raw=p.encodeDirectPolicy(policy);
  assert.deepEqual(p.decodeDirectPolicy(raw,origin,"bob","alice",generation,now),policy);
  assert.notEqual(roomId,ep.experimentalRoomFor(origin,"alice","bob",generation));
  for(const invalid of [null,"reserved",raw+"x",JSON.stringify(policy),p.encodeDirectPolicy({...policy,activationId:"c".repeat(32)})])assert.equal(p.decodeDirectPolicy(invalid,origin,"alice","bob",generation,now),null);
  assert.equal(p.decodeDirectPolicy(raw,origin,"alice","bob","c".repeat(64),now),null);
  assert.equal(p.decodeDirectPolicy(raw,"https://other.example","alice","bob",generation,now),null);
});
test("direct signatures and recipient scope cannot be substituted for experimental messages",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const own={deviceId:"alice-device",ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,""),curve25519:key(1),revokedAt:null};
  const origin="https://fixture.example",generation="a".repeat(64),activationId="b".repeat(32),now=Date.now(),roomId=p.directRoomFor(origin,"alice","bob",generation,activationId);
  const policy={version:1,mode:"encrypted-direct",participants:["alice","bob"],generation,activationId,roomId,activatedAt:now-100};
  const request={action:"send",deviceId:own.deviceId,peerAccountId:"bob",roomId,activationId,timestamp:now,nonce:"c".repeat(64),eventId:"d".repeat(32),createdAt:now,recipients:[{deviceId:"bob-device",ed25519:key(2),curve25519:key(3)}],ownRecipients:[],content:{algorithm:"m.megolm.v1.aes-sha2",ciphertext:"Y2lwaGVydGV4dA",device_id:own.deviceId,sender_key:own.curve25519,session_id:key(4)}};
  const signed=req=>c.directMessageRequestSchema.parse({...req,signature:sign(null,Buffer.from(c.directMessageStatement(origin,"alice",2,req)),privateKey).toString("base64").replace(/=+$/,"")});
  const valid=signed(request);
  assert.equal(p.verifyDirectMessage(origin,"alice",2,valid,own,policy,now),true);
  assert.equal(p.verifyDirectMessage(origin,"alice",2,signed({...request,createdAt:now-101}),own,policy,now),false);
  assert.equal(p.verifyDirectMessage(origin,"alice",2,{...valid,activationId:"f".repeat(32)},own,policy,now),false);
  assert.equal(m.experimentalMessageRequestSchema.safeParse(valid).success,false);
  assert.equal(c.directMessageRequestSchema.safeParse({...valid,roomId:ep.experimentalRoomFor(origin,"alice","bob",generation)}).success,false);
  const {ownRecipients,...missing}=valid;
  assert.equal(c.directMessageRequestSchema.safeParse(missing).success,false);
  assert.equal(p.verifyDirectMessage(origin,"alice",2,valid,{...own,revokedAt:now},policy,now),false);
});


test("direct history is strictly activation-scoped with explicit sibling audiences",()=>{
  const now=Date.now(),key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const own={deviceId:"alice-device",ed25519:key(1),curve25519:key(2)},peer={deviceId:"bob-device",ed25519:key(3),curve25519:key(4)};
  const activationId="a".repeat(32),generation="b".repeat(64),roomId=p.directRoomFor("https://fixture.example","alice","bob",generation,activationId);
  const context=c.directRoomContextSchema.parse({peerAccountId:"bob",generation,roomId,activationId,activatedAt:now-1000});
  const event={eventId:"c".repeat(32),roomId,activationId,senderAccountId:"bob",peerAccountId:"alice",senderDeviceId:peer.deviceId,content:{algorithm:"m.megolm.v1.aes-sha2",ciphertext:"YQ",device_id:peer.deviceId,sender_key:peer.curve25519,session_id:key(5)},recipients:[own],ownRecipients:[],createdAt:now,queuedAt:now,expiresAt:now+m.EXPERIMENTAL_MESSAGE_RETENTION_MS,sequence:1,fingerprint:"d".repeat(64),proof:{authVersion:3,timestamp:now,nonce:"e".repeat(64),signature:Buffer.alloc(64).toString("base64").replace(/=+$/,"")}};
  const check=e=>c.validateDirectHistory({events:[e],nextAfter:1,hasMore:false},context,"alice","bob",own,0,now);
  assert.equal(check(event).events.length,1);
  assert.equal(c.reconstructDirectSend(event).activationId,activationId);
  assert.deepEqual(c.reconstructDirectSend(event).ownRecipients,[]);
  for(const change of [{activationId:"f".repeat(32)},{ownRecipients:undefined},{ownRecipients:{}},{recipients:[peer]},{createdAt:now-1001,expiresAt:now-1001+m.EXPERIMENTAL_MESSAGE_RETENTION_MS},{roomId:ep.experimentalRoomFor("https://fixture.example","alice","bob",generation)}])assert.throws(()=>check({...event,...change}));
  assert.throws(()=>m.validateExperimentalHistory({events:[event],nextAfter:1,hasMore:false},roomId,"alice","bob",own,0,now));
});


test("direct history cursor advances over invisible rows, preserving legacy expiry",()=>{
  const now=Date.now(),key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const own={deviceId:"alice-device",ed25519:key(1),curve25519:key(2)},peer={deviceId:"bob-device",ed25519:key(3),curve25519:key(4)};
  const activationId="a".repeat(32),generation="b".repeat(64),roomId=p.directRoomFor("https://fixture.example","alice","bob",generation,activationId);
  const context={peerAccountId:"bob",generation,roomId,activationId,activatedAt:now-1000};
  const event={eventId:"c".repeat(32),roomId,activationId,senderAccountId:"bob",peerAccountId:"alice",senderDeviceId:peer.deviceId,content:{algorithm:"m.megolm.v1.aes-sha2",ciphertext:"YQ",device_id:peer.deviceId,sender_key:peer.curve25519,session_id:key(5)},recipients:[own],ownRecipients:[],createdAt:now,queuedAt:now,expiresAt:now+c.DIRECT_MESSAGE_RETENTION_MS,sequence:81,fingerprint:"d".repeat(64),proof:{authVersion:3,timestamp:now,nonce:"e".repeat(64),signature:Buffer.alloc(64).toString("base64").replace(/=+$/,"")}};
  const check=(events,nextAfter,hasMore,after=0)=>c.validateDirectHistory({events,nextAfter,hasMore},context,"alice","bob",own,after,now);
  assert.equal(check([],80,true).nextAfter,80);
  assert.equal(check([event],90,true,80).events.length,1);
  assert.equal(check([{...event,expiresAt:now+m.EXPERIMENTAL_MESSAGE_RETENTION_MS}],81,false,80).events.length,1);
  assert.throws(()=>check([],80,true,80));
  assert.throws(()=>check([event],80,false,0));
  assert.throws(()=>check([{...event,expiresAt:now+12345}],81,false));
});


test("direct receipt proof binds exact event and fingerprint, distinct from a send or history",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const now=Date.now(),origin="https://fixture.example",generation="a".repeat(64),activationId="b".repeat(32);
  const roomId=p.directRoomFor(origin,"alice","bob",generation,activationId);
  const own={deviceId:"alice-device",ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,""),curve25519:Buffer.alloc(32,1).toString("base64").replace(/=+$/,""),revokedAt:null};
  const policy={version:1,mode:"encrypted-direct",participants:["alice","bob"],generation,activationId,roomId,activatedAt:now-100};
  const proof={action:"receipt",deviceId:own.deviceId,peerAccountId:"bob",roomId,activationId,timestamp:now,nonce:"c".repeat(64),eventId:"d".repeat(32),fingerprint:"e".repeat(64)};
  const signed=c.directMessageRequestSchema.parse({...proof,signature:sign(null,Buffer.from(c.directMessageStatement(origin,"alice",2,proof)),privateKey).toString("base64").replace(/=+$/,"")});
  assert.equal(p.verifyDirectMessage(origin,"alice",2,signed,own,policy,now),true);
  assert.equal(p.verifyDirectMessage(origin,"alice",2,{...signed,fingerprint:"f".repeat(64)},own,policy,now),false);
  assert.equal(p.verifyDirectMessage(origin,"alice",2,{...signed,eventId:"f".repeat(32)},own,policy,now),false);
  assert.equal(c.directReceiptSchema.safeParse({state:"accepted",eventId:proof.eventId,sequence:1,fingerprint:proof.fingerprint}).success,true);
  assert.equal(c.directReceiptSchema.safeParse({state:"accepted",eventId:proof.eventId,sequence:1}).success,false);
});


test("direct encrypted relations authenticate ownership and room scope, with page-local projection",()=>{
  const rel=load("src/lib/e2ee/direct-message-actions.ts",{"./message-contract":m});
  const activationId="a".repeat(32),fingerprint="b".repeat(64);
  const ref=(actor,eventId,device=actor+"-device")=>({activationId,senderAccountId:actor,senderDeviceId:device,eventId,fingerprint});
  const original=ref("alice","1".repeat(32)),replyId="2".repeat(32),editId="3".repeat(32),removeId="4".repeat(32);
  const make=(actor,id,body,action)=>rel.makeDirectPlaintext(actor,activationId,id,body,action);
  const parse=(actor,id,raw)=>rel.parseDirectPlaintext(raw,actor,activationId,id);
  assert.equal(parse("bob",replyId,make("bob",replyId,"hello",{kind:"reply",target:original})).action.kind,"reply");
  assert.throws(()=>make("bob",editId,"forged",{kind:"edit",target:original}));
  assert.throws(()=>make("bob",removeId,"",{kind:"remove",target:original}));
  assert.throws(()=>make("alice",editId,"cross-room",{kind:"edit",target:{...original,activationId:"f".repeat(32)}}));
  assert.throws(()=>make("alice",original.eventId,"self",{kind:"reply",target:original}));
  assert.throws(()=>make("alice",removeId,"not empty",{kind:"remove",target:original}));
  assert.throws(()=>make("alice",editId," ",{kind:"edit",target:original}));
  assert.deepEqual(parse("alice",editId,make("alice",editId,"copy",{kind:"forward"})).action,{kind:"forward"});
  const row=(r,sequence,body,action)=>({id:r.eventId,reference:r,sequence,body,action,status:"decrypted"});
  const first=row(original,1,"before");
  const edit=row(ref("alice",editId),2,"after",{kind:"edit",target:original});
  const remove=row(ref("alice",removeId),3,"",{kind:"remove",target:original});
  const [edited]=rel.projectDirectPage([first,edit]);
  assert.equal(edited.body,"after");assert.equal(edited.edited,true);
  const [removed]=rel.projectDirectPage([first,edit,remove]);
  assert.equal(removed.body,null);assert.equal(removed.removed,true);
  assert.equal(first.body,"before");
  assert.equal(rel.projectDirectPage([edit])[0].body,null);
  assert.equal(rel.projectDirectPage([first,{...edit,reference:ref("bob",editId)}])[0].body,"before");
  assert.equal(rel.projectDirectPage([first,{...edit,action:{kind:"edit",target:{...original,fingerprint:"f".repeat(64)}}}])[0].body,"before");
  assert.equal(rel.projectDirectPage([first,remove,{...edit,sequence:4}])[0].removed,true);
});


test("reply preview uses only the verified current page and never exposes removed content",()=>{
  const rel=load("src/lib/e2ee/direct-message-actions.ts",{"./message-contract":m});
  const activationId="a".repeat(32),fingerprint="b".repeat(64);
  const ref=(actor,eventId)=>({activationId,senderAccountId:actor,senderDeviceId:actor+"-device",eventId,fingerprint});
  const original=ref("alice","1".repeat(32)),reply=ref("bob","2".repeat(32)),removal=ref("alice","3".repeat(32));
  const rows=[{id:"one",reference:original,sequence:1,body:"secret",status:"decrypted"},{id:"two",reference:reply,sequence:2,body:"reply",status:"decrypted",action:{kind:"reply",target:original}}];
  assert.equal(rel.projectDirectPage(rows)[1].replyPreview,"secret");
  assert.equal(rel.projectDirectPage(rows.slice(1))[0].replyPreview,undefined);
  assert.equal(rel.projectDirectPage([...rows,{id:"three",reference:removal,sequence:3,body:"",status:"decrypted",action:{kind:"remove",target:original}}])[1].replyPreview,undefined);
});
