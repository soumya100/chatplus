const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const ts=require("typescript");
const {createHash,generateKeyPairSync,sign,verify}=require("node:crypto");
function load(path,overrides={}){
  const code=ts.transpileModule(fs.readFileSync(path,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const mod={exports:{}};
  new Function("require","module","exports",code)(name=>Object.hasOwn(overrides,name)?overrides[name]:require(name),mod,mod.exports);
  return mod.exports;
}
const m=load("src/lib/e2ee/message-contract.ts");
const c=load("src/lib/e2ee/session-readiness.ts",{"./message-contract":m});
const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
const sender={deviceId:"alice-device",curve25519:key(1)};
const recipient={deviceId:"bob-device",ed25519:key(2),curve25519:key(3)};
const now=Date.now();
const meta={readinessEpoch:"a".repeat(32),challengeId:"a".repeat(32),roomId:"!chatplus-test-"+"b".repeat(64)+":chatplus.invalid",sessionId:key(4),senderDeviceId:sender.deviceId,recipientDeviceId:recipient.deviceId,expiresAt:now+600000};
const value={...meta,secret:"f".repeat(64)};
const ciphertext={algorithm:"m.megolm.v1.aes-sha2",ciphertext:"Y2lwaGVydGV4dA",device_id:sender.deviceId,sender_key:sender.curve25519,session_id:meta.sessionId};
const commitment=v=>createHash("sha256").update(c.sessionCommitmentInput("https://fixture.example","alice","bob",v)).digest("hex");
test("session challenge binds room, native Megolm session, sender and intended recipient",()=>{
  const input={...meta,ciphertext};
  assert.deepEqual(c.validateSessionChallenge(input,meta.roomId,sender,recipient.deviceId,now),input);
  for(const changed of [{...input,roomId:"!chatplus-test-"+"c".repeat(64)+":chatplus.invalid"},{...input,recipientDeviceId:"other-device"},{...input,ciphertext:{...ciphertext,sender_key:key(5)}},{...input,ciphertext:{...ciphertext,session_id:key(6)}},{...input,expiresAt:now+700000},{...input,secret:value.secret}]){
    assert.throws(()=>c.validateSessionChallenge(changed,meta.roomId,sender,recipient.deviceId,now));
  }
});
test("challenge commitment changes with secret, session, account, expiry and device",()=>{
  assert.equal(c.sessionSecretSchema.parse(value).secret,value.secret);
  for(const changed of [{...value,readinessEpoch:"b".repeat(32)},{...value,secret:"e".repeat(64)},{...value,challengeId:"e".repeat(32)},{...value,sessionId:key(6)},{...value,recipientDeviceId:"other-device"},{...value,expiresAt:meta.expiresAt+1}]){
    assert.notEqual(commitment(changed),commitment(value));
  }
  assert.notEqual(c.sessionCommitmentInput("https://fixture.example","alice","bob",value),c.sessionCommitmentInput("https://fixture.example","bob","alice",value));
  assert.equal(c.sameSession(meta,value),true);
  assert.equal(c.sameSession(meta,{...value,challengeId:"d".repeat(32)}),false);
});
test("expired, rotated or changed-device evidence cannot confirm current session",()=>{
  const evidence=c.sessionEvidenceSchema.parse({...meta,recipient,commitment:commitment(value),confirmedAt:now});
  const expected={roomId:meta.roomId,sessionId:meta.sessionId,senderDeviceId:sender.deviceId,recipient};
  assert.equal(c.sessionEvidenceCurrent(evidence,expected,now),true);
  assert.equal(c.sessionEvidenceCurrent(evidence,expected,meta.expiresAt),false);
  assert.equal(c.sessionEvidenceCurrent(evidence,{...expected,sessionId:key(7)},now),false);
  assert.equal(c.sessionEvidenceCurrent(evidence,{...expected,recipient:{...recipient,ed25519:key(7)}},now),false);
  assert.equal(c.sessionEvidenceCurrent(evidence,{...expected,senderDeviceId:"other-device"},now),false);
  assert.equal(c.sessionEvidenceSchema.safeParse({...evidence,secret:value.secret}).success,false);
});


test("readiness requires an exact signed recipient attestation, not just a local confirmation timestamp",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const actualRecipient={...recipient,ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,"")};
  const actualSender={...sender,ed25519:key(8)};
  const binding={roomId:meta.roomId,sessionId:meta.sessionId,senderDeviceId:sender.deviceId,sender:actualSender,recipient:actualRecipient,generation:"a".repeat(64)};
  const unsigned={...meta,generation:binding.generation,sender:actualSender,recipient:actualRecipient,commitment:commitment(value),recipientAuthVersion:3,signedAt:now};
  const statement=x=>c.sessionConfirmationStatement("https://fixture.example","alice","bob",x);
  const signature=sign(null,Buffer.from(statement(unsigned)),privateKey).toString("base64").replace(/=+$/,"");
  const confirmation=c.sessionConfirmationSchema.parse({...unsigned,signature});
  const evidence=c.sessionEvidenceSchema.parse({...meta,recipient:actualRecipient,commitment:commitment(value),confirmedAt:now,confirmation});
  assert.equal(c.sessionConfirmationCurrent(evidence,binding,now),true);
  assert.equal(verify(null,Buffer.from(statement(confirmation)),publicKey,Buffer.from(signature,"base64")),true);
  assert.equal(c.sessionConfirmationCurrent({...evidence,confirmation:undefined},binding,now),false);
  for(const changed of [{...confirmation,readinessEpoch:"b".repeat(32)},{...confirmation,generation:"b".repeat(64)},{...confirmation,commitment:"e".repeat(64)},{...confirmation,sender:{...actualSender,ed25519:key(9)}},{...confirmation,recipient:{...actualRecipient,curve25519:key(9)}},{...confirmation,signedAt:meta.expiresAt}]){
    assert.equal(c.sessionConfirmationCurrent({...evidence,confirmation:changed},binding,now),false);
    assert.equal(verify(null,Buffer.from(statement(changed)),publicKey,Buffer.from(signature,"base64")),false);
  }
  assert.equal(verify(null,Buffer.from(statement({...confirmation,recipientAuthVersion:4})),publicKey,Buffer.from(signature,"base64")),false);
  assert.equal(c.sessionConfirmationCurrent(evidence,binding,meta.expiresAt),false);
  assert.equal(c.sessionConfirmationCurrent({...evidence,confirmedAt:now+1},binding,now),false);
  assert.equal(c.sessionConfirmationSchema.safeParse({...confirmation,secret:value.secret}).success,false);
  assert.equal(c.signedSessionReceiptSchema.safeParse({...value,confirmation}).success,true);
  assert.equal(c.signedSessionReceiptSchema.safeParse(value).success,false);
});
