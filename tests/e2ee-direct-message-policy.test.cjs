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
