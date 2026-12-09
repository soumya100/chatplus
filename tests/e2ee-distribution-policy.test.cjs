const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const { generateKeyPairSync, sign } = require("node:crypto");
function load(path, overrides={}) {
  const output=ts.transpileModule(fs.readFileSync(path,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const mod={exports:{}};
  new Function("require","module","exports",output)(name=>Object.hasOwn(overrides,name)?overrides[name]:require(name),mod,mod.exports);
  return mod.exports;
}
const devicePolicy=load("src/lib/e2ee/device-policy.ts");
const {distributionRequestSchema,distributionStatement,verifyDistributionRequest}=load("src/lib/e2ee/distribution-policy.ts",{"./device-policy":devicePolicy});
test("distribution proof binds origin, sender, session, target, action and nonce with freshness",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const key=Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,"");
  const now=Date.now(),origin="https://fixture.example";
  const request={action:"claim",senderDeviceId:"sender-device",targetAccountId:"bob",targetDeviceId:"target-device",timestamp:now,nonce:"a".repeat(64)};
  const signature=sign(null,Buffer.from(distributionStatement(origin,"alice",2,request)),privateKey).toString("base64").replace(/=+$/,"");
  const signed=distributionRequestSchema.parse({...request,signature});
  assert.equal(verifyDistributionRequest(origin,"alice",2,signed,key,now),true);
  for(const changed of [{...signed,targetAccountId:"other"},{...signed,targetDeviceId:"other-device"},{...signed,senderDeviceId:"other-device"},{...signed,nonce:"b".repeat(64)},{...signed,timestamp:now-1}]) assert.equal(verifyDistributionRequest(origin,"alice",2,changed,key,now),false);
  assert.equal(verifyDistributionRequest(origin,"alice",3,signed,key,now),false);
  assert.equal(verifyDistributionRequest(origin,"other",2,signed,key,now),false);
  assert.equal(verifyDistributionRequest("https://other.example","alice",2,signed,key,now),false);
  assert.equal(verifyDistributionRequest(origin,"alice",2,signed,key,now+60001),false);
  assert.equal(distributionRequestSchema.safeParse({...signed,privateKey:"invalid"}).success,false);
});
