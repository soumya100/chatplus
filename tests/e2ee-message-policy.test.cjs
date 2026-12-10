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
const c=load("src/lib/e2ee/message-contract.ts");
const p=load("src/lib/e2ee/message-policy.ts",{"./message-contract":c});
test("experimental ciphertext signatures bind room, audience, sender and payload without plaintext fields",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const own={deviceId:"alice-device",ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,""),curve25519:key(1),revokedAt:null};
  const origin="https://fixture.example",now=Date.now();
  const room=p.experimentalRoomFor(origin,"alice","bob");
  assert.equal(room,p.experimentalRoomFor(origin,"bob","alice"));
  const req={action:"send",deviceId:own.deviceId,peerAccountId:"bob",roomId:room,timestamp:now,nonce:"a".repeat(64),eventId:"b".repeat(32),createdAt:now,recipients:[{deviceId:"bob-device",ed25519:key(2),curve25519:key(3)}],content:{algorithm:"m.megolm.v1.aes-sha2",ciphertext:"Y2lwaGVydGV4dA",device_id:own.deviceId,sender_key:own.curve25519,session_id:key(4)}};
  const signature=sign(null,Buffer.from(c.experimentalMessageStatement(origin,"alice",2,req)),privateKey).toString("base64").replace(/=+$/,"");
  const parsed=c.experimentalMessageRequestSchema.parse({...req,signature});
  assert.equal(p.verifyExperimentalMessage(origin,"alice",2,parsed,own,now),true);
  for(const changed of [{...parsed,peerAccountId:"other"},{...parsed,roomId:p.experimentalRoomFor(origin,"alice","other")},{...parsed,content:{...parsed.content,ciphertext:"Y2hhbmdlZA"}},{...parsed,recipients:[{...parsed.recipients[0],curve25519:key(5)}]}]) assert.equal(p.verifyExperimentalMessage(origin,"alice",2,changed,own,now),false);
  assert.equal(p.verifyExperimentalMessage(origin,"alice",3,parsed,own,now),false);
  assert.equal(p.verifyExperimentalMessage(origin,"alice",2,parsed,{...own,revokedAt:now},now),false);
  assert.equal(p.verifyExperimentalMessage(origin,"alice",2,parsed,own,now+60001),false);
  assert.equal(c.experimentalMessageRequestSchema.safeParse({...parsed,text:"plaintext"}).success,false);
  assert.equal(c.experimentalMessageRequestSchema.safeParse({...parsed,content:{...parsed.content,body:"plaintext"}}).success,false);
  assert.equal(c.experimentalMessageRequestSchema.safeParse({...parsed,recipients:[parsed.recipients[0],parsed.recipients[0]]}).success,false);
  assert.equal(c.experimentalMessageIdentity(origin,"alice",parsed),c.experimentalMessageIdentity(origin,"alice",{...parsed,timestamp:now+1,nonce:"c".repeat(64)}));
});
