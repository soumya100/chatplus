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
  const proof={action:"send",deviceId:own.deviceId,peerAccountId:"bob",peerDeviceId:peer.deviceId,generation:"",timestamp:now,nonce:"a".repeat(64),flowId,eventId:"b".repeat(32),event};
  const signature=sign(null,Buffer.from(c.sasStatement(origin,"alice",2,proof)),privateKey).toString("base64").replace(/=+$/,"");
  const request=c.sasRequestSchema.parse({...proof,signature});
  assert.equal(p.verifySasRequest(origin,"alice",2,request,own,peer,now),true);
  for(const changed of [{...request,generation:"a".repeat(64)},{...request,flowId:"c".repeat(32)},{...request,eventId:"c".repeat(32)},{...request,nonce:"b".repeat(64)},{...request,event:{...event,content:{...event.content,timestamp:now+1}}},{...request,peerAccountId:"other"}])assert.equal(p.verifySasRequest(origin,"alice",2,changed,own,peer,now),false);
  assert.equal(p.verifySasRequest(origin,"alice",3,request,own,peer,now),false);
  assert.equal(p.verifySasRequest(origin,"alice",2,request,own,{...peer,revokedAt:now},now),false);
  assert.equal(p.verifySasRequest(origin,"alice",2,request,own,peer,now+60001),false);
  assert.equal(c.sasRequestSchema.safeParse({...request,generation:"bad"}).success,false);
  const {generation,...unbound}=request;
  assert.equal(c.sasRequestSchema.safeParse(unbound).success,false);
  assert.equal(c.sasEventIdentity(origin,"alice",request),c.sasEventIdentity(origin,"alice",{...request,nonce:"c".repeat(64),timestamp:now+1}));
});


test("native SAS accept omits the start-only method field and keeps all negotiated cryptographic fields",()=>{
  const key=Buffer.alloc(32,7).toString("base64").replace(/=+$/,"");
  const accept={type:"m.key.verification.accept",content:{transaction_id:flowId,hash:"sha256",key_agreement_protocol:"curve25519-hkdf-sha256",message_authentication_code:"hkdf-hmac-sha256.v2",short_authentication_string:["decimal","emoji"],commitment:key}};
  assert.deepEqual(c.sasEventSchema.parse(accept),accept);
  assert.deepEqual(c.extractSasEvent({event_type:accept.type,body:JSON.stringify({messages:{"@alice:test":{"alice-device":accept.content}}})},"@alice:test","alice-device",flowId,"bob-device"),accept);
  for(const field of ["hash","key_agreement_protocol","message_authentication_code","short_authentication_string","commitment","transaction_id"]){
    const content={...accept.content};
    delete content[field];
    assert.equal(c.sasEventSchema.safeParse({...accept,content}).success,false,field+" must remain required");
  }
  assert.equal(c.sasEventSchema.safeParse({...accept,content:{...accept.content,method:"m.sas.v1"}}).success,false,"method is start-only in the pinned native SDK contract");
  assert.equal(c.sasEventSchema.safeParse({...accept,content:{...accept.content,commitment:"invalid"}}).success,false);
  const start={type:"m.key.verification.start",content:{transaction_id:flowId,from_device:"alice-device",method:"m.sas.v1",hashes:["sha256"],key_agreement_protocols:["curve25519-hkdf-sha256"],message_authentication_codes:["hkdf-hmac-sha256.v2"],short_authentication_string:["decimal","emoji"]}};
  assert.equal(c.sasEventSchema.safeParse(start).success,true);
  const {method,...withoutMethod}=start.content;
  assert.equal(c.sasEventSchema.safeParse({...start,content:withoutMethod}).success,false);
});


test("SAS client validates exact inbound device identities and transaction lifetime",()=>{
  const item={flowId,eventId:"c".repeat(32),event,senderAccountId:"alice",senderDeviceId:"alice-device",recipientAccountId:"bob",recipientDeviceId:"bob-device",generation:"",queuedAt:now,fingerprint:"d".repeat(64),proof:{authVersion:2,timestamp:now,nonce:"e".repeat(64),signature:"A".repeat(86)}};
  const page={active:true,flowId,expiresAt:now+600000,events:[item]};
  assert.deepEqual(c.validateSasPull(page,"bob","bob-device","alice","alice-device","",now),page);
  for(const changed of [{...page,expiresAt:now},{...page,events:[item,item]},{...page,events:[{...item,recipientDeviceId:"other-device"}]},{...page,events:[{...item,flowId:"b".repeat(32)}]},{...page,events:[{...item,queuedAt:now+120000}]}])assert.throws(()=>c.validateSasPull(changed,"bob","bob-device","alice","alice-device","",now));
  assert.throws(()=>c.validateSasPull(page,"bob","bob-device","alice","alice-device","b".repeat(64),now));
  const reconstructed=c.reconstructSasSend(item);
  assert.equal(reconstructed.generation,"");
  assert.equal(reconstructed.deviceId,item.senderDeviceId);
  assert.equal(reconstructed.peerDeviceId,item.recipientDeviceId);
});


test("live SAS pull can bind the expected transaction without changing idle pull",()=>{
  const base={action:"pull",deviceId:"alice-device",peerAccountId:"bob",peerDeviceId:"bob-device",generation:"",timestamp:now,nonce:"a".repeat(64),signature:"A".repeat(86)};
  const idle=c.sasRequestSchema.parse(base);
  const live=c.sasRequestSchema.parse({...base,flowId});
  assert.notEqual(c.sasStatement("https://fixture.example","alice",2,idle),c.sasStatement("https://fixture.example","alice",2,live));
  assert.equal(c.sasRequestSchema.safeParse({...base,flowId:"bad"}).success,false);
});


test("SAS approval binds the exact displayed comparison, flow and expiry locally",()=>{
  const view={phase:"compare",flowId,expiresAt:now+60_000,emoji:[],decimals:[1234,5678,9191]};
  const binding=c.sasComparisonBinding(view,now);
  assert.ok(binding);
  assert.equal(c.matchesSasComparison(view,binding,now),true);
  for(const changed of [{...view,flowId:"b".repeat(32)},{...view,expiresAt:now+60_001},{...view,decimals:[1234,5678,9190]},{...view,phase:"confirmed"},{...view,decimals:[1234,5678]},{...view,decimals:[999,5678,9191]},{...view,emoji:[{symbol:"🐶",description:"Dog"}]}]){
    assert.equal(c.matchesSasComparison(changed,binding,now),false);
  }
  assert.equal(c.matchesSasComparison(view,binding,view.expiresAt),false);
  assert.equal(c.matchesSasComparison(view,undefined,now),false);
  assert.equal(c.sasComparisonBinding(null,now),null);
  const emoji=Array.from({length:7},(_,i)=>({symbol:String(i),description:"Symbol "+i}));
  const full={...view,emoji};
  const fullBinding=c.sasComparisonBinding(full,now);
  assert.ok(fullBinding);
  assert.equal(c.matchesSasComparison({...full,emoji:[...emoji].reverse()},fullBinding,now),false);
});


test("SAS observed session identity changes on account switch, re-login and version change",()=>{
  const identity=c.sasSessionIdentity("alice",2,now);
  assert.ok(identity);
  assert.notEqual(c.sasSessionIdentity("bob",2,now),identity);
  assert.notEqual(c.sasSessionIdentity("alice",3,now),identity);
  assert.notEqual(c.sasSessionIdentity("alice",2,now+1),identity);
  for(const args of [["",2,now],["alice",-1,now],["alice",2,0],["alice",2,undefined],["alice",2,now,true],["alice",2,now,"false"]])assert.equal(c.sasSessionIdentity(...args),null);
});
test("SAS effective expiry never extends either deadline",()=>{
  assert.equal(c.sasEffectiveExpiry(now+600000,0),now+600000);
  assert.equal(c.sasEffectiveExpiry(now+600000,now+1000),now+1000);
  assert.equal(c.sasEffectiveExpiry(now+1000,now+600000),now+1000);
  assert.throws(()=>c.sasEffectiveExpiry(now,-1));
  assert.throws(()=>c.sasEffectiveExpiry(NaN,now));
});
