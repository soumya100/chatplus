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
const sr=load("src/lib/e2ee/session-readiness.ts",{"./message-contract":m});
const mp=load("src/lib/e2ee/message-policy.ts",{"./message-contract":m});
const c=load("src/lib/e2ee/consent-contract.ts",{"./message-contract":m,"./session-readiness":sr});
const dc=load("src/lib/e2ee/direct-message-contract.ts",{"./message-contract":m});
const dp=load("src/lib/e2ee/direct-message-policy.ts",{"./message-contract":m,"./direct-message-contract":dc});
const p=load("src/lib/e2ee/consent-policy.ts",{"./consent-contract":c,"./session-readiness":sr,"./message-policy":mp,"./direct-message-policy":dp});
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
  const init={action:"initialize-friendship",deviceId:own.deviceId,peerAccountId:"bob",generation:"",timestamp:now,nonce:"e".repeat(64)};
  const proof=c.consentRequestSchema.parse({...init,signature:sign(null,Buffer.from(c.consentStatement(origin,"alice",2,init)),privateKey).toString("base64").replace(/=+$/,"")});
  assert.equal(p.verifyConsent(origin,"alice",2,proof,own,now),true);
  assert.equal(p.verifyConsent(origin,"alice",2,{...proof,action:"status"},own,now),false);
  assert.equal(c.consentRequestSchema.safeParse({...proof,generation:"c".repeat(64)}).success,false);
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
  const response={state:"agreed",generation:"",readinessEpoch:"b".repeat(32),offerId:"a".repeat(32),expiresAt:Date.now()+1000,proposedByMe:true,activationAllowed:false,encryptionActive:false,plaintextBlocked:false,readiness:{mutualConsent:true,signedSessionReadiness:true,publishedDeviceKeys:true,legacyHistoryEmpty:true,legacyOutboxEmpty:true,legacyUploadWindowClear:true}};
  assert.equal(c.consentStatusSchema.parse(response).activationAllowed,false);
  assert.equal(c.consentStatusSchema.safeParse({...response,generation:"invalid"}).success,false);
  assert.equal(c.consentStatusSchema.safeParse({...response,activationAllowed:true}).success,false);
  assert.equal(c.consentStatusSchema.safeParse({...response,encryptionActive:true}).success,false);
  assert.equal(c.consentStatusSchema.safeParse({...response,readiness:{...response.readiness,publishedDeviceKeys:"true"}}).success,false);
});

test("server verifies full recipient-signed session batch and sender-signed offer binding",()=>{
  const keys=()=>generateKeyPairSync("ed25519"),a=keys(),b=keys();
  const pub=k=>Buffer.from(k.publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,"");
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const sender={deviceId:"alice-device",ed25519:pub(a),curve25519:key(1)},recipient={deviceId:"bob-device",ed25519:pub(b),curve25519:key(2)};
  const own={...sender,revokedAt:null},peer={...recipient,revokedAt:null};
  const origin="https://fixture.example",now=Date.now(),generation="a".repeat(64);
  const proof={readinessEpoch:"e".repeat(32),challengeId:"b".repeat(32),roomId:mp.experimentalRoomFor(origin,"alice","bob",generation),sessionId:key(3),senderDeviceId:sender.deviceId,recipientDeviceId:recipient.deviceId,expiresAt:now+300000,generation,sender,recipient,commitment:"c".repeat(64),recipientAuthVersion:3,signedAt:now};
  const signature=sign(null,Buffer.from(sr.sessionConfirmationStatement(origin,"alice","bob",proof)),b.privateKey).toString("base64").replace(/=+$/,"");
  const req={action:"attest",deviceId:sender.deviceId,peerAccountId:"bob",generation,timestamp:now,nonce:"d".repeat(64),offerId:"e".repeat(32),confirmations:[{...proof,signature}]};
  const signed=c.consentRequestSchema.parse({...req,signature:sign(null,Buffer.from(c.consentStatement(origin,"alice",2,req)),a.privateKey).toString("base64").replace(/=+$/,"")});
  assert.equal(p.verifyConsent(origin,"alice",2,signed,own,now),true);
  assert.equal(p.verifyReadinessConfirmations(origin,"alice",signed,own,[peer],now),true);
  assert.equal(p.verifyReadinessConfirmations(origin,"alice",{...signed,confirmations:[{...proof,signature,readinessEpoch:""}]},own,[peer],now),false);
  assert.equal(p.verifyReadinessConfirmations(origin,"alice",{...signed,confirmations:[{...proof,signature,readinessEpoch:"f".repeat(32)}]},own,[peer],now),false);
  assert.equal(p.verifyConsent(origin,"alice",2,{...signed,offerId:"f".repeat(32)},own,now),false);
  assert.equal(p.verifyReadinessConfirmations(origin,"alice",{...signed,confirmations:[{...proof,signature,commitment:"d".repeat(64)}]},own,[peer],now),false);
  assert.equal(p.verifyReadinessConfirmations(origin,"alice",signed,own,[peer,{...peer,deviceId:"other-device"}],now),false);
  assert.equal(p.verifyReadinessConfirmations(origin,"alice",signed,own,[{...peer,revokedAt:now}],now),false);
  assert.equal(p.verifyReadinessConfirmations(origin,"alice",signed,own,[peer],proof.expiresAt),false);
});


test("readiness requires sibling attestations for the exact same outbound session and scope",()=>{
  const keys=()=>generateKeyPairSync("ed25519"),a=keys(),b=keys(),s=keys();
  const pub=k=>Buffer.from(k.publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,"");
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const sender={deviceId:"alice-device",ed25519:pub(a),curve25519:key(1)},recipient={deviceId:"bob-device",ed25519:pub(b),curve25519:key(2)},sibling={deviceId:"alice-sibling",ed25519:pub(s),curve25519:key(3)};
  const own={...sender,revokedAt:null},peer={...recipient,revokedAt:null},ownSibling={...sibling,revokedAt:null};
  const origin="https://fixture.example",now=Date.now(),generation="a".repeat(64);
  const make=(receiver,k,account,challengeId,sessionId=key(4))=>{
    const proof={readinessEpoch:"e".repeat(32),challengeId,roomId:mp.experimentalRoomFor(origin,"alice","bob",generation),sessionId,senderDeviceId:sender.deviceId,recipientDeviceId:receiver.deviceId,expiresAt:now+300000,generation,sender,recipient:receiver,commitment:"c".repeat(64),recipientAuthVersion:3,signedAt:now};
    return {...proof,signature:sign(null,Buffer.from(sr.sessionConfirmationStatement(origin,"alice",account,proof)),k.privateKey).toString("base64").replace(/=+$/,"")};
  };
  const peerProof=make(recipient,b,"bob","b".repeat(32)),siblingProof=make(sibling,s,"alice","c".repeat(32));
  const req={action:"attest",deviceId:sender.deviceId,peerAccountId:"bob",generation,timestamp:now,nonce:"d".repeat(64),offerId:"e".repeat(32),confirmations:[peerProof],siblingConfirmations:[siblingProof]};
  const signed=c.consentRequestSchema.parse({...req,signature:sign(null,Buffer.from(c.consentStatement(origin,"alice",2,req)),a.privateKey).toString("base64").replace(/=+$/,"")});
  const check=request=>p.verifyReadinessConfirmations(origin,"alice",request,own,[peer],now,[own,ownSibling]);
  assert.equal(check(signed),true);
  assert.equal(check({...signed,siblingConfirmations:undefined}),false);
  assert.equal(check({...signed,siblingConfirmations:[make(sibling,s,"alice","c".repeat(32),key(5))]}),false);
  assert.equal(check({...signed,siblingConfirmations:[make(sibling,s,"bob","c".repeat(32))]}),false);
  assert.equal(check({...signed,siblingConfirmations:[make(sibling,s,"alice","b".repeat(32))]}),false);
  assert.equal(p.verifyConsent(origin,"alice",2,{...signed,siblingConfirmations:[]},own,now),false);
});


test("activation preparation approval is signed over exact offer and evidence revision and never activates",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const own={deviceId:"alice-device",ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,""),curve25519:Buffer.alloc(32,1).toString("base64").replace(/=+$/,""),revokedAt:null};
  const now=Date.now(),origin="https://fixture.example";
  const req={action:"approve-preparation",deviceId:own.deviceId,peerAccountId:"bob",generation:"a".repeat(64),timestamp:now,nonce:"b".repeat(64),offerId:"c".repeat(32),activationRevision:"d".repeat(32)};
  const signed=c.consentRequestSchema.parse({...req,signature:sign(null,Buffer.from(c.consentStatement(origin,"alice",2,req)),privateKey).toString("base64").replace(/=+$/,"")});
  assert.equal(p.verifyConsent(origin,"alice",2,signed,own,now),true);
  assert.equal(p.verifyConsent(origin,"alice",2,{...signed,activationRevision:"e".repeat(32)},own,now),false);
  assert.equal(p.verifyConsent(origin,"alice",2,{...signed,offerId:"f".repeat(32)},own,now),false);
  const {activationRevision,...missing}=signed;
  assert.equal(c.consentRequestSchema.safeParse(missing).success,false);
  assert.equal(c.consentRequestSchema.safeParse({...signed,activate:true}).success,false);
  assert.equal(c.consentRequestSchema.safeParse({...signed,action:"activate"}).success,false);
});


test("direct readiness binds the candidate and rejects experimental confirmations",()=>{
  const keys=()=>generateKeyPairSync("ed25519"),a=keys(),b=keys();
  const pub=k=>Buffer.from(k.publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,"");
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const sender={deviceId:"alice-device",ed25519:pub(a),curve25519:key(1)},recipient={deviceId:"bob-device",ed25519:pub(b),curve25519:key(2)};
  const own={...sender,revokedAt:null},peer={...recipient,revokedAt:null},origin="https://fixture.example",now=Date.now(),generation="a".repeat(64),directPreparationId="b".repeat(32);
  const make=roomId=>{const proof={readinessEpoch:"e".repeat(32),challengeId:"c".repeat(32),roomId,sessionId:key(3),senderDeviceId:sender.deviceId,recipientDeviceId:recipient.deviceId,expiresAt:now+300000,generation,sender,recipient,commitment:"d".repeat(64),recipientAuthVersion:3,signedAt:now};return {...proof,signature:sign(null,Buffer.from(sr.sessionConfirmationStatement(origin,"alice","bob",proof)),b.privateKey).toString("base64").replace(/=+$/,"")};};
  const req={action:"attest",deviceId:sender.deviceId,peerAccountId:"bob",generation,timestamp:now,nonce:"d".repeat(64),offerId:"e".repeat(32),directPreparationId,confirmations:[make(dp.directRoomFor(origin,"alice","bob",generation,directPreparationId))],siblingConfirmations:[]};
  const signed=c.consentRequestSchema.parse({...req,signature:sign(null,Buffer.from(c.consentStatement(origin,"alice",2,req)),a.privateKey).toString("base64").replace(/=+$/,"")});
  assert.equal(p.verifyConsent(origin,"alice",2,signed,own,now),true);
  assert.equal(p.verifyReadinessConfirmations(origin,"alice",signed,own,[peer],now),true);
  assert.equal(p.verifyReadinessConfirmations(origin,"alice",{...signed,confirmations:[make(mp.experimentalRoomFor(origin,"alice","bob",generation))]},own,[peer],now),false);
  assert.equal(p.verifyReadinessConfirmations(origin,"alice",{...signed,directPreparationId:"f".repeat(32)},own,[peer],now),false);
  assert.equal(p.verifyReadinessConfirmations(origin,"alice",{...signed,directPreparationId:undefined},own,[peer],now),false);
  assert.equal(p.verifyConsent(origin,"alice",2,{...signed,directPreparationId:undefined},own,now),false);
});


test("staging cutover is explicit, account-pair restricted and never authorized by a preparation signature",()=>{
  const {stagingCutoverAllowed:allowed}=load("src/lib/e2ee/staging-cutover-policy.ts");
  const origin="https://chatplus-git-staging-soumya100s-projects.vercel.app";
  const env={REDIS_KEY_PREFIX:"staging:",VERCEL_ENV:"preview",VERCEL_GIT_COMMIT_REF:"staging",CHATAPP_STAGING_CONFIRMATION:"staging-only",E2EE_STAGING_CUTOVER_PAIR:"alice,bob"};
  for(const flag of ["E2EE_DEVICE_REGISTRY_ENABLED","E2EE_KEY_DISTRIBUTION_ENABLED","E2EE_DEVICE_EVENTS_ENABLED","E2EE_EXPERIMENTAL_MESSAGES_ENABLED","E2EE_CONSENT_ENABLED","E2EE_DIRECT_CIPHERTEXT_PILOT_ENABLED","E2EE_STAGING_CUTOVER_ENABLED"])env[flag]="true";
  assert.equal(allowed(origin,"alice","bob",env),true);
  assert.equal(allowed(origin,"bob","alice",env),true);
  const local="http://localhost:3102",a="a".repeat(32),b="b".repeat(32);
  const ci={...env,VERCEL_ENV:undefined,VERCEL_GIT_COMMIT_REF:undefined,CHATAPP_STAGING_CONFIRMATION:undefined,
    E2EE_STAGING_CUTOVER_PAIR:undefined,GITHUB_ACTIONS:"true",GITHUB_REPOSITORY:"soumya100/chatplus",
    NEXTAUTH_URL:local,UPSTASH_REDIS_REST_URL:"http://127.0.0.1:8079",CHATAPP_DISPOSABLE_CI_PAIR:a+","+b};
  assert.equal(allowed(local,a,b,ci),true);
  assert.equal(allowed(origin,a,b,ci),false);
  assert.equal(allowed(local,a,"c".repeat(32),ci),false);
  for(const change of [{VERCEL_ENV:"preview"},{VERCEL_ENV:"production"},{VERCEL:"1"},{VERCEL_URL:"example.invalid"},
    {GITHUB_ACTIONS:undefined},{GITHUB_REPOSITORY:"another/repo"},{NEXTAUTH_URL:origin},{UPSTASH_REDIS_REST_URL:"https://example.invalid"},
    {REDIS_KEY_PREFIX:""},{CHATAPP_STAGING_CONFIRMATION:"staging-only"},{E2EE_STAGING_CUTOVER_PAIR:a+","+b},{E2EE_CONSENT_ENABLED:"false"}]){
    assert.equal(allowed(local,a,b,{...ci,...change}),false);
  }
  for(const change of [{REDIS_KEY_PREFIX:""},{VERCEL_ENV:"production"},{VERCEL_GIT_COMMIT_REF:"main"},{CHATAPP_STAGING_CONFIRMATION:""},{E2EE_STAGING_CUTOVER_ENABLED:"false"},{E2EE_DIRECT_CIPHERTEXT_PILOT_ENABLED:"false"},{E2EE_STAGING_CUTOVER_PAIR:"alice,bob,charlie"},{E2EE_STAGING_CUTOVER_PAIR:"alice,alice"}])assert.equal(allowed(origin,"alice","bob",{...env,...change}),false);
  assert.equal(allowed(origin,"alice","charlie",env),false);
  assert.equal(allowed("https://chatplus.vercel.app","alice","bob",env),false);
  assert.equal(allowed(origin,"alice","bob",{}),false);
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const own={deviceId:"alice-device",ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,""),curve25519:Buffer.alloc(32,1).toString("base64").replace(/=+$/,""),revokedAt:null};
  const now=Date.now(),request={action:"commit-staging-pilot",deviceId:own.deviceId,peerAccountId:"bob",generation:"a".repeat(64),timestamp:now,nonce:"b".repeat(64),offerId:"c".repeat(32),activationRevision:"d".repeat(32),directPreparationId:"e".repeat(32)};
  const signed=c.consentRequestSchema.parse({...request,signature:sign(null,Buffer.from(c.consentStatement(origin,"alice",2,request)),privateKey).toString("base64").replace(/=+$/,"")});
  assert.equal(p.verifyConsent(origin,"alice",2,signed,own,now),true);
  assert.equal(p.verifyConsent(origin,"alice",2,{...signed,action:"commit-production-direct"},own,now),false);
  const live={...request,action:"commit-production-direct"};
  const liveOrigin="https://chatplus-delta.vercel.app";
  const approved=c.consentRequestSchema.parse({...live,signature:sign(null,Buffer.from(c.consentStatement(liveOrigin,"alice",2,live)),privateKey).toString("base64").replace(/=+$/,"")});
  assert.equal(p.verifyConsent(liveOrigin,"alice",2,approved,own,now),true);
  assert.equal(p.verifyConsent(liveOrigin,"alice",2,{...approved,action:"commit-staging-pilot"},own,now),false);
  assert.equal(p.verifyConsent(origin,"alice",2,{...signed,action:"approve-preparation"},own,now),false);
  assert.equal(p.verifyConsent(origin,"alice",2,{...signed,directPreparationId:"f".repeat(32)},own,now),false);
  assert.equal(p.verifyConsent(origin,"alice",2,{...signed,activationRevision:"f".repeat(32)},own,now),false);
  assert.equal(c.consentRequestSchema.safeParse({...signed,directPreparationId:undefined}).success,false);
});

test("production activation requires exact reviewed main, origin, pair and every prerequisite",()=>{
  const {productionCutoverAllowed:allowed}=load("src/lib/e2ee/staging-cutover-policy.ts");
  const origin="https://chatplus-delta.vercel.app",sha="a".repeat(40);
  const env={NEXTAUTH_URL:origin,VERCEL_ENV:"production",VERCEL_GIT_COMMIT_REF:"main",VERCEL_GIT_COMMIT_SHA:sha,
    E2EE_DIRECT_REVIEWED_SHA:sha,E2EE_PRODUCTION_DIRECT_PAIR:"alice,bob"};
  const flags=["DEVICE_REGISTRY","KEY_DISTRIBUTION","DEVICE_EVENTS","EXPERIMENTAL_MESSAGES","CONSENT","DIRECT_CIPHERTEXT_PILOT","SAS","PRODUCTION_DIRECT"].map(x=>"E2EE_"+x+"_ENABLED");
  for(const flag of flags)env[flag]="true";
  assert.ok(allowed(origin,"alice","bob",env)&&allowed(origin,"bob","alice",env));
  assert.equal(allowed(origin,"alice","other",env),false);
  assert.equal(allowed("http://localhost:3102","alice","bob",env),false);
  for(const change of [...flags.map(key=>({[key]:"false"})),{REDIS_KEY_PREFIX:"staging:"},{VERCEL_ENV:"preview"},{VERCEL_GIT_COMMIT_REF:"staging"},
    {VERCEL_GIT_COMMIT_REF:"HEAD"},{VERCEL_GIT_COMMIT_REF:undefined},{E2EE_DIRECT_REVIEWED_SHA:undefined},{VERCEL_GIT_COMMIT_SHA:"b".repeat(40)},{E2EE_PRODUCTION_DIRECT_PAIR:"alice,bob,eve"},
    {CHATAPP_DISPOSABLE_CI_PAIR:"alice,bob"},{E2EE_STAGING_CUTOVER_ENABLED:"true"}])
    assert.equal(allowed(origin,"alice","bob",{...env,...change}),false);
});

test("only an authenticated reserved production conversation with a validated room can report active",async()=>{
  const prior=process.env.VERCEL_ENV;
  let reserved=false,room=null,origin="https://chatplus-delta.vercel.app";
  const flags=["E2EE_DIRECT_CIPHERTEXT_PILOT_ENABLED","E2EE_KEY_DISTRIBUTION_ENABLED","E2EE_DEVICE_EVENTS_ENABLED"];
  const saved=flags.map(key=>process.env[key]);
  const {GET}=load("src/app/api/e2ee/conversation-status/route.ts",{
    "next-auth":{getServerSession:async()=>({user:{id:"alice",authVersion:1}})},
    "@/lib/auth":{authOptions:{}}, "@/lib/db":{db:{exists:async()=>reserved}},
    "@/lib/chat-access":{hasCurrentChatAccess:async()=>true},
    "@/lib/e2ee/conversation-policy":{conversationPolicyKey:id=>id},
    "@/lib/e2ee/device-policy":{deviceRegistryOrigin:()=>origin},
    "@/lib/e2ee/staging-cutover-policy":load("src/lib/e2ee/staging-cutover-policy.ts"),
    "@/lib/ratelimit":{rateLimit:async()=>({success:true})},
    "@/lib/e2ee/message-store":{getDirectEncryptedRoomContext:async()=>room}
  });
  const {chatEncryptionStatusSchema:schema}=load("src/lib/e2ee/chat-status-contract.ts");
  const read=async()=>schema.parse(await (await GET(new Request(origin+"/api/e2ee/conversation-status?chatId=alice--bob"))).json());
  try{
    for(const flag of flags)process.env[flag]="true";
    process.env.VERCEL_ENV="production";
    const legacy=await read();
    assert.equal(legacy.encryptionActive,false);
    assert.equal(legacy.experimentAvailable,false);
    assert.equal(legacy.directSetupAvailable,undefined);
    assert.equal(schema.safeParse({...legacy,directSetupAvailable:true,experimentAvailable:true}).success,false);
    assert.equal(schema.safeParse({...legacy,directSetupAvailable:true,mode:"reserved"}).success,false);
    assert.equal(schema.safeParse({...legacy,encryptionActive:true}).success,false);
    reserved=true;
    assert.equal((await read()).encryptionActive,false);
    room={activationId:"a".repeat(32)};
    assert.equal((await read()).encryptionActive,true);
    process.env.VERCEL_ENV="preview";
    assert.equal((await read()).encryptionActive,false);
    process.env.VERCEL_ENV="production";
    origin="https://other.example";
    assert.equal((await read()).encryptionActive,false);
  }finally{
    [...flags,"VERCEL_ENV"].forEach((key,i)=>{const old=[...saved,prior][i];if(old===undefined)delete process.env[key];else process.env[key]=old});
  }
});
