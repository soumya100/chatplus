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
const contract=load("src/lib/e2ee/distribution-contract.ts");
const {distributionRequestSchema,distributionStatement,verifyDistributionRequest}=load("src/lib/e2ee/distribution-policy.ts",{"./device-policy":devicePolicy,"./distribution-contract":contract});
test("distribution proof binds origin, sender, session, target, action and nonce with freshness",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const key=Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,"");
  const now=Date.now(),origin="https://fixture.example";
  const request={action:"claim",senderDeviceId:"sender-device",targetAccountId:"bob",targetDeviceId:"target-device",generation:"",timestamp:now,nonce:"a".repeat(64)};
  const signature=sign(null,Buffer.from(distributionStatement(origin,"alice",2,request)),privateKey).toString("base64").replace(/=+$/,"");
  const signed=distributionRequestSchema.parse({...request,signature});
  assert.equal(verifyDistributionRequest(origin,"alice",2,signed,key,now),true);
  for(const changed of [{...signed,generation:"a".repeat(64)},{...signed,targetAccountId:"other"},{...signed,targetDeviceId:"other-device"},{...signed,senderDeviceId:"other-device"},{...signed,nonce:"b".repeat(64)},{...signed,timestamp:now-1}]) assert.equal(verifyDistributionRequest(origin,"alice",2,changed,key,now),false);
  assert.equal(verifyDistributionRequest(origin,"alice",3,signed,key,now),false);
  assert.equal(verifyDistributionRequest(origin,"other",2,signed,key,now),false);
  assert.equal(verifyDistributionRequest("https://other.example","alice",2,signed,key,now),false);
  assert.equal(verifyDistributionRequest(origin,"alice",2,signed,key,now+60001),false);
  assert.equal(distributionRequestSchema.safeParse({...signed,privateKey:"invalid"}).success,false);
  assert.equal(distributionRequestSchema.safeParse({...signed,generation:"invalid"}).success,false);
  const {generation,...unbound}=signed;
  assert.equal(distributionRequestSchema.safeParse(unbound).success,false);
});


test("browser validates exact recipient device queries and single-use claims before SDK processing",()=>{
  const user="@u_fixture:chatplus.invalid", device="target-device";
  const key=Buffer.alloc(32,2).toString("base64").replace(/=+$/,"");
  const signature=Buffer.alloc(64,3).toString("base64").replace(/=+$/,"");
  const signatures={[user]:{["ed25519:"+device]:signature}};
  const bundle={algorithms:["m.olm.v1.curve25519-aes-sha2","m.megolm.v1.aes-sha2"],device_id:device,user_id:user,keys:{["ed25519:"+device]:key,["curve25519:"+device]:key},signatures};
  const query={device_keys:{[user]:{[device]:bundle}},failures:{}};
  assert.deepEqual(contract.validateDeviceQuery(query,user),query);
  assert.throws(()=>contract.validateDeviceQuery(query,"@other:fixture.invalid"));
  assert.throws(()=>contract.validateDeviceQuery({...query,device_keys:{[user]:{[device]:{...bundle,device_id:"wrong-device"}}}},user));
  const claim={one_time_keys:{[user]:{[device]:{"signed_curve25519:a":{key,signatures}}}},failures:{}};
  assert.equal(Object.keys(contract.validatePrekeyClaim(claim,user,device)).length,1);
  assert.throws(()=>contract.validatePrekeyClaim(claim,user,"other-device"));
  assert.throws(()=>contract.validatePrekeyClaim({one_time_keys:{[user]:{}},failures:{}},user,device));
  assert.throws(()=>contract.validatePrekeyClaim({one_time_keys:{[user]:{[device]:{"signed_curve25519:a":{key,signatures,fallback:true}}}},failures:{}},user,device));
});


test("own-account directory requires exact full active roster including the current device",()=>{
  const user="@u_fixture:chatplus.invalid";
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const signature=Buffer.alloc(64,3).toString("base64").replace(/=+$/,"");
  const a={deviceId:"current-device",ed25519:key(1),curve25519:key(2)},b={deviceId:"sibling-device",ed25519:key(3),curve25519:key(4)};
  const bundle=d=>({algorithms:["m.olm.v1.curve25519-aes-sha2","m.megolm.v1.aes-sha2"],device_id:d.deviceId,user_id:user,keys:{["ed25519:"+d.deviceId]:d.ed25519,["curve25519:"+d.deviceId]:d.curve25519},signatures:{[user]:{["ed25519:"+d.deviceId]:signature}}});
  const query=rows=>({device_keys:{[user]:Object.fromEntries(rows.map(d=>[d.deviceId,bundle(d)]))},failures:{}});
  assert.deepEqual(contract.validateOwnDeviceDirectory(query([a,b]),user,[a,b]),query([a,b]));
  for(const rows of [[a],[b],[a,b,{...b,deviceId:"unexpected-device"}],[a,{...b,curve25519:key(5)}]])assert.throws(()=>contract.validateOwnDeviceDirectory(query(rows),user,[a,b]));
  assert.throws(()=>contract.validateOwnDeviceDirectory(query([a]),user,[a,a]));
});
test("own-account signed claim permits siblings only and requires empty friendship generation",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const key=Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,"");
  const now=Date.now(),origin="https://fixture.example";
  const base={action:"claim",senderDeviceId:"current-device",targetAccountId:"alice",targetDeviceId:"sibling-device",generation:"",timestamp:now,nonce:"a".repeat(64)};
  const signed=req=>distributionRequestSchema.parse({...req,signature:sign(null,Buffer.from(distributionStatement(origin,"alice",2,req)),privateKey).toString("base64").replace(/=+$/,"")});
  assert.equal(verifyDistributionRequest(origin,"alice",2,signed(base),key,now),true);
  assert.equal(verifyDistributionRequest(origin,"alice",2,signed({...base,targetDeviceId:base.senderDeviceId}),key,now),false);
  assert.equal(verifyDistributionRequest(origin,"alice",2,signed({...base,generation:"b".repeat(64)}),key,now),false);
});
