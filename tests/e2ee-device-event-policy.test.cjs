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
const contract=load("src/lib/e2ee/device-event-contract.ts");
const policy=load("src/lib/e2ee/device-event-policy.ts",{"./device-event-contract":contract});
test("signed device events bind recipient, ciphertext, action, session and freshness and reject plaintext fields",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const own={deviceId:"alice-device",ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,""),curve25519:key(1),revokedAt:null};
  const peer={deviceId:"bob-device",ed25519:key(2),curve25519:key(3),revokedAt:null};
  const now=Date.now(),origin="https://fixture.example";
  const req={action:"send",deviceId:own.deviceId,peerAccountId:"bob",peerDeviceId:peer.deviceId,generation:"",timestamp:now,nonce:"a".repeat(64),eventId:"b".repeat(32),createdAt:now,envelope:{algorithm:"m.olm.v1.curve25519-aes-sha2",senderKey:own.curve25519,recipientKey:peer.curve25519,type:0,body:"Y2lwaGVydGV4dA"}};
  const signature=sign(null,Buffer.from(contract.deviceEventStatement(origin,"alice",2,req)),privateKey).toString("base64").replace(/=+$/,"");
  const signed=contract.deviceEventRequestSchema.parse({...req,signature});
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,signed,own,peer,now),true);
  for(const changed of [{...signed,generation:"a".repeat(64)},{...signed,peerAccountId:"other"},{...signed,eventId:"c".repeat(32)},{...signed,envelope:{...signed.envelope,body:"Y2hhbmdlZA"}},{...signed,envelope:{...signed.envelope,recipientKey:key(4)}}]) assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,changed,own,peer,now),false);
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",3,signed,own,peer,now),false);
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,signed,own,{...peer,revokedAt:now},now),false);
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,signed,own,peer,now+60001),false);
  assert.equal(contract.deviceEventRequestSchema.safeParse({...signed,text:"plaintext"}).success,false);
  assert.equal(contract.deviceEventRequestSchema.safeParse({...signed,envelope:{...signed.envelope,privateKey:"secret"}}).success,false);
  assert.equal(contract.deviceEventIdentity(origin,"alice",signed),contract.deviceEventIdentity(origin,"alice",{...signed,nonce:"c".repeat(64),timestamp:now+1}));
});


test("browser inbox validation binds both devices and reconstructs the original signed event",()=>{
  const now=Date.now(), key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const own={deviceId:"bob-device",curve25519:key(2)}, peer={deviceId:"alice-device",curve25519:key(1)};
  const envelope={algorithm:"m.olm.v1.curve25519-aes-sha2",senderKey:peer.curve25519,recipientKey:own.curve25519,type:0,body:"Y2lwaGVydGV4dA"};
  const event={eventId:"a".repeat(32),senderAccountId:"alice",senderDeviceId:peer.deviceId,recipientAccountId:"bob",recipientDeviceId:own.deviceId,state:"pending",generation:"",queuedAt:now,expiresAt:now+contract.DEVICE_EVENT_RETENTION_MS,fingerprint:"b".repeat(64),envelope,proof:{authVersion:2,timestamp:now,nonce:"c".repeat(64),signature:Buffer.alloc(64,4).toString("base64").replace(/=+$/,""),createdAt:now}};
  assert.deepEqual(contract.validateDeviceInbox({events:[event],hasMore:false},"bob",own,"alice",peer,"",now).events[0],event);
  assert.equal(contract.reconstructSendProof(event).peerAccountId,"bob");
  assert.equal(contract.reconstructSendProof(event).generation,"");
  assert.throws(()=>contract.validateDeviceInbox({events:[event],hasMore:false},"bob",own,"alice",peer,"a".repeat(64),now));
  assert.equal(contract.deviceEventRequestSchema.safeParse({...event,generation:"invalid"}).success,false);
  assert.deepEqual(contract.extractOlmEnvelope(contract.olmEventContent(envelope),peer.curve25519,own.curve25519),envelope);
  const native = {...contract.olmEventContent(envelope), "org.matrix.msgid":"challenge-1"};
  assert.deepEqual(contract.extractOlmEnvelope(native,peer.curve25519,own.curve25519),envelope);
  for (const extra of [{"org.matrix.msgid":""},{"org.matrix.msgid":"x".repeat(256)},{unexpected:true}]) {
    assert.throws(()=>contract.extractOlmEnvelope({...native,...extra},peer.curve25519,own.curve25519));
  }
  for(const changed of [{...event,recipientDeviceId:"other-device"},{...event,senderAccountId:"other"},{...event,expiresAt:now},{...event,envelope:{...envelope,senderKey:key(3)}}]) assert.throws(()=>contract.validateDeviceInbox({events:[changed],hasMore:false},"bob",own,"alice",peer,"",now));
  assert.throws(()=>contract.validateDeviceInbox({events:[event,event],hasMore:false},"bob",own,"alice",peer,"",now));
  assert.throws(()=>contract.extractOlmEnvelope(contract.olmEventContent(envelope),peer.curve25519,key(3)));
});


test("native room-key fanout must exactly cover independently compared devices",()=>{
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const user="@peer:chatplus.invalid", sender=key(1);
  const expected=[{deviceId:"peer-device-a",curve25519:key(2)},{deviceId:"peer-device-b",curve25519:key(3)}];
  const envelope=recipient=>({algorithm:"m.olm.v1.curve25519-aes-sha2",sender_key:sender,ciphertext:{[recipient.curve25519]:{type:0,body:"Y2lwaGVydGV4dA"}},"org.matrix.msgid":"fixture-id"});
  const make=messages=>({id:"sdk-request",event_type:"m.room.encrypted",body:JSON.stringify({messages})});
  const good=make({[user]:Object.fromEntries(expected.map(device=>[device.deviceId,envelope(device)]))});
  assert.equal(contract.validateRoomKeyPackets([good],user,sender,expected)[0].recipients.length,2);
  assert.throws(()=>contract.validateRoomKeyPackets([make({[user]:{[expected[0].deviceId]:envelope(expected[0])}})],user,sender,expected));
  assert.throws(()=>contract.validateRoomKeyPackets([good,good],user,sender,expected));
  assert.throws(()=>contract.validateRoomKeyPackets([make({[user]:{[expected[0].deviceId]:envelope(expected[1]),[expected[1].deviceId]:envelope(expected[1])}})],user,sender,expected));
  assert.throws(()=>contract.validateRoomKeyPackets([make({[user]:{[expected[0].deviceId]:envelope(expected[0])},"@outsider:test":{}})],user,sender,expected));
  const room="!chatplus-test-"+"a".repeat(64)+":chatplus.invalid";
  assert.deepEqual(contract.validateTestRoomKey({room_id:room,algorithm:"m.megolm.v1.aes-sha2",session_id:"fixture-session"},room),{sessionId:"fixture-session"});
  assert.throws(()=>contract.validateTestRoomKey({room_id:"!real:chatplus.invalid",algorithm:"m.megolm.v1.aes-sha2",session_id:"fixture-session"},room));
});


test("discard proof binds exact event fingerprint and cannot be reused as acknowledgement",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const own={deviceId:"alice-device",ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,""),curve25519:key(1),revokedAt:null};
  const peer={deviceId:"bob-device",ed25519:key(2),curve25519:key(3),revokedAt:null};
  const origin="https://fixture.example",now=Date.now();
  const req={action:"discard",deviceId:own.deviceId,peerAccountId:"bob",peerDeviceId:peer.deviceId,generation:"a".repeat(64),eventId:"b".repeat(32),fingerprint:"c".repeat(64),timestamp:now,nonce:"d".repeat(64)};
  const signature=sign(null,Buffer.from(contract.deviceEventStatement(origin,"alice",2,req)),privateKey).toString("base64").replace(/=+$/,"");
  const signed=contract.deviceEventRequestSchema.parse({...req,signature});
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,signed,own,peer,now),true);
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,{...signed,fingerprint:"e".repeat(64)},own,peer,now),false);
  const {fingerprint,...rest}=signed;
  assert.equal(contract.deviceEventRequestSchema.safeParse(rest).success,false);
  const ack=contract.deviceEventRequestSchema.parse({...rest,action:"ack"});
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,ack,own,peer,now),false);
});


test("same-account encrypted device events require distinct active sibling identities and empty generation",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const own={deviceId:"current-device",ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,""),curve25519:key(1),revokedAt:null};
  const peer={deviceId:"sibling-device",ed25519:key(2),curve25519:key(3),revokedAt:null};
  const origin="https://fixture.example",now=Date.now();
  const base={action:"pull",deviceId:own.deviceId,peerAccountId:"alice",peerDeviceId:peer.deviceId,generation:"",timestamp:now,nonce:"a".repeat(64)};
  const signed=req=>contract.deviceEventRequestSchema.parse({...req,signature:sign(null,Buffer.from(contract.deviceEventStatement(origin,"alice",2,req)),privateKey).toString("base64").replace(/=+$/,"")});
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,signed(base),own,peer,now),true);
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,signed({...base,generation:"b".repeat(64)}),own,peer,now),false);
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,signed({...base,peerDeviceId:own.deviceId}),own,own,now),false);
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,signed(base),own,{...peer,revokedAt:now},now),false);
  assert.throws(()=>contract.validateDeviceInbox({events:[],hasMore:false},"alice",own,"alice",own,"",now));
  assert.throws(()=>contract.validateDeviceInbox({events:[],hasMore:false},"alice",own,"alice",peer,"b".repeat(64),now));
});


test("conversation-scoped sibling proof binds the conversation and rejects cross-account use",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const own={deviceId:"current-device",ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,""),curve25519:key(1),revokedAt:null};
  const peer={deviceId:"sibling-device",ed25519:key(2),curve25519:key(3),revokedAt:null};
  const origin="https://fixture.example",now=Date.now();
  const base={action:"pull",deviceId:own.deviceId,peerAccountId:"alice",peerDeviceId:peer.deviceId,conversationAccountId:"bob",generation:"b".repeat(64),timestamp:now,nonce:"a".repeat(64)};
  const signed=req=>contract.deviceEventRequestSchema.parse({...req,signature:sign(null,Buffer.from(contract.deviceEventStatement(origin,"alice",2,req)),privateKey).toString("base64").replace(/=+$/,"")});
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,signed(base),own,peer,now),true);
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,{...signed(base),conversationAccountId:"charlie"},own,peer,now),false);
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,signed({...base,peerAccountId:"bob"}),own,peer,now),false);
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,signed({...base,conversationAccountId:"alice"}),own,peer,now),false);
});
test("multi-account room-key fanout covers exactly each account-qualified device",()=>{
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,""),sender=key(1);
  const expected=[{user:"@a:test",deviceId:"same-device",curve25519:key(2)},{user:"@b:test",deviceId:"same-device",curve25519:key(3)}];
  const envelope=d=>({algorithm:"m.olm.v1.curve25519-aes-sha2",sender_key:sender,ciphertext:{[d.curve25519]:{type:0,body:"Y2lwaGVydGV4dA"}}});
  const messages=Object.fromEntries(expected.map(d=>[d.user,{[d.deviceId]:envelope(d)}]));
  const make=m=>({id:"request",event_type:"m.room.encrypted",body:JSON.stringify({messages:m})});
  assert.equal(contract.validateMultiAccountRoomKeyPackets([make(messages)],sender,expected)[0].recipients.length,2);
  assert.throws(()=>contract.validateMultiAccountRoomKeyPackets([make({"@a:test":messages["@a:test"]})],sender,expected));
  assert.throws(()=>contract.validateMultiAccountRoomKeyPackets([make({...messages,"@outsider:test":messages["@b:test"]})],sender,expected));
});


test("direct preparation scope binds signature and rejects ordinary diagnostics",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const own={deviceId:"alice-device",ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,""),curve25519:key(1),revokedAt:null};
  const peer={deviceId:"bob-device",ed25519:key(2),curve25519:key(3),revokedAt:null};
  const origin="https://fixture.example",now=Date.now();
  const req={action:"pull",deviceId:own.deviceId,peerAccountId:"bob",peerDeviceId:peer.deviceId,generation:"a".repeat(64),directPreparationId:"b".repeat(32),timestamp:now,nonce:"c".repeat(64)};
  const signed=contract.deviceEventRequestSchema.parse({...req,signature:sign(null,Buffer.from(contract.deviceEventStatement(origin,"alice",2,req)),privateKey).toString("base64").replace(/=+$/,"")});
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,signed,own,peer,now),true);
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,{...signed,directPreparationId:undefined},own,peer,now),false);
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,{...signed,directPreparationId:"d".repeat(32)},own,peer,now),false);
  const room="!chatplus-direct-"+"a".repeat(64)+":chatplus.invalid",payload={algorithm:"m.megolm.v1.aes-sha2",room_id:room,session_id:"session"};
  assert.equal(contract.validateDirectPreparationRoomKey(payload,room).sessionId,"session");
  assert.throws(()=>contract.validateTestRoomKey(payload,room));
});


test("active direct key packets sign the distinct activation scope",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const own={deviceId:"alice-device",ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,""),curve25519:key(1),revokedAt:null};
  const peer={deviceId:"bob-device",ed25519:key(2),curve25519:key(3),revokedAt:null};
  const origin="https://fixture.example",now=Date.now(),req={action:"pull",deviceId:own.deviceId,peerAccountId:"bob",peerDeviceId:peer.deviceId,generation:"a".repeat(64),directActivationId:"b".repeat(32),timestamp:now,nonce:"c".repeat(64)};
  const signed=contract.deviceEventRequestSchema.parse({...req,signature:sign(null,Buffer.from(contract.deviceEventStatement(origin,"alice",2,req)),privateKey).toString("base64").replace(/=+$/,"")});
  assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,signed,own,peer,now),true);
  for(const change of [{directActivationId:"d".repeat(32)},{directActivationId:undefined,directPreparationId:req.directActivationId},{directPreparationId:req.directActivationId},{generation:""}])assert.equal(policy.verifyDeviceEventRequest(origin,"alice",2,{...signed,...change},own,peer,now),false);
});
