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
const c=load("src/lib/e2ee/sas-contract.ts");
const p=load("src/lib/e2ee/sas-policy.ts",{"./sas-contract":c});
const flowId="a".repeat(32);
const now=Date.now();
const event={type:"m.key.verification.request",content:{transaction_id:flowId,from_device:"alice-device",methods:["m.sas.v1"],timestamp:now}};
test("SAS native transport only accepts one exact recipient and strict native events",()=>{
  const request={event_type:event.type,body:JSON.stringify({messages:{"@bob:test":{"bob-device":event.content}}})};
  assert.deepEqual(c.extractSasEvent(request,"@bob:test","bob-device",flowId,"alice-device"),event);
  for(const [user,device,flow,sender] of [["@other:test","bob-device",flowId,"alice-device"],["@bob:test","other-device",flowId,"alice-device"],["@bob:test","bob-device","b".repeat(32),"alice-device"],["@bob:test","bob-device",flowId,"other-device"]]){
    assert.throws(()=>c.extractSasEvent(request,user,device,flow,sender));
  }
  assert.equal(c.sasEventSchema.safeParse({...event,content:{...event.content,secret:"do not transport"}}).success,false);
  assert.equal(c.sasEventSchema.safeParse({...event,type:"m.room.message"}).success,false);
});
test("SAS signed transport binds exact origin, account, device, session, event and nonce",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const own={deviceId:"alice-device",ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,""),curve25519:key(1),revokedAt:null};
  const peer={deviceId:"bob-device",ed25519:key(2),curve25519:key(3),revokedAt:null};
  const origin="https://fixture.example";
  const proof={action:"send",deviceId:own.deviceId,peerAccountId:"bob",peerDeviceId:peer.deviceId,timestamp:now,nonce:"a".repeat(64),flowId,eventId:"b".repeat(32),event};
  const signature=sign(null,Buffer.from(c.sasStatement(origin,"alice",2,proof)),privateKey).toString("base64").replace(/=+$/,"");
  const request=c.sasRequestSchema.parse({...proof,signature});
  assert.equal(p.verifySasRequest(origin,"alice",2,request,own,peer,now),true);
  for(const changed of [{...request,flowId:"c".repeat(32)},{...request,eventId:"c".repeat(32)},{...request,nonce:"b".repeat(64)},{...request,event:{...event,content:{...event.content,timestamp:now+1}}},{...request,peerAccountId:"other"}])assert.equal(p.verifySasRequest(origin,"alice",2,changed,own,peer,now),false);
  assert.equal(p.verifySasRequest(origin,"alice",3,request,own,peer,now),false);
  assert.equal(p.verifySasRequest(origin,"alice",2,request,own,{...peer,revokedAt:now},now),false);
  assert.equal(p.verifySasRequest(origin,"alice",2,request,own,peer,now+60001),false);
  assert.equal(c.sasEventIdentity(origin,"alice",request),c.sasEventIdentity(origin,"alice",{...request,nonce:"c".repeat(64),timestamp:now+1}));
});
