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
const c=load("src/lib/e2ee/consent-contract.ts",{"./message-contract":m});
const p=load("src/lib/e2ee/consent-policy.ts",{"./consent-contract":c});
test("consent proof binds account, exact offer, action, roster and session",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const own={deviceId:"alice-device",ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,""),curve25519:key(1),revokedAt:null};
  const {revokedAt,...pub}=own;
  const now=Date.now(),origin="https://fixture.example";
  const req={action:"propose",deviceId:own.deviceId,peerAccountId:"bob",generation:"",timestamp:now,nonce:"a".repeat(64),offerId:"b".repeat(32),ownRoster:[pub],peerRoster:[{deviceId:"bob-device",ed25519:key(2),curve25519:key(3)}]};
  const signature=sign(null,Buffer.from(c.consentStatement(origin,"alice",2,req)),privateKey).toString("base64").replace(/=+$/,"");
  const signed=c.consentRequestSchema.parse({...req,signature});
  assert.equal(p.verifyConsent(origin,"alice",2,signed,own,now),true);
  for(const changed of [{...signed,generation:"a".repeat(64)},{...signed,action:"accept"},{...signed,offerId:"c".repeat(32)},{...signed,peerAccountId:"charlie"},{...signed,peerRoster:[{...signed.peerRoster[0],curve25519:key(4)}]}])assert.equal(p.verifyConsent(origin,"alice",2,changed,own,now),false);
  assert.equal(p.verifyConsent(origin,"alice",3,signed,own,now),false);
  assert.equal(p.verifyConsent(origin,"alice",2,signed,{...own,revokedAt:now},now),false);
  assert.equal(p.verifyConsent(origin,"alice",2,signed,own,now+60001),false);
  assert.equal(c.consentRequestSchema.safeParse({...signed,activate:true}).success,false);
  assert.equal(c.consentRequestSchema.safeParse({...signed,generation:"invalid"}).success,false);
  const {generation,...unbound}=signed;
  assert.equal(c.consentRequestSchema.safeParse(unbound).success,false);
  assert.equal(c.consentStatusSchema.safeParse({state:"none",activationAllowed:true,encryptionActive:false,plaintextBlocked:false}).success,false);
});


test("readiness flags never authorize activation even when every server check passes",()=>{
  const response={state:"agreed",generation:"",offerId:"a".repeat(32),expiresAt:Date.now()+1000,proposedByMe:true,activationAllowed:false,encryptionActive:false,plaintextBlocked:false,readiness:{mutualConsent:true,publishedDeviceKeys:true,legacyHistoryEmpty:true,legacyOutboxEmpty:true,legacyUploadWindowClear:true}};
  assert.equal(c.consentStatusSchema.parse(response).activationAllowed,false);
  assert.equal(c.consentStatusSchema.safeParse({...response,generation:"invalid"}).success,false);
  assert.equal(c.consentStatusSchema.safeParse({...response,activationAllowed:true}).success,false);
  assert.equal(c.consentStatusSchema.safeParse({...response,encryptionActive:true}).success,false);
  assert.equal(c.consentStatusSchema.safeParse({...response,readiness:{...response.readiness,publishedDeviceKeys:"true"}}).success,false);
});
