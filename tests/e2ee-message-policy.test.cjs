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
  const generation="1".repeat(64),newGeneration="2".repeat(64);
  const newRoom=p.experimentalRoomFor(origin,"alice","bob",generation);
  assert.equal(newRoom,p.experimentalRoomFor(origin,"bob","alice",generation));
  assert.notEqual(newRoom,room);
  assert.notEqual(newRoom,p.experimentalRoomFor(origin,"alice","bob",newGeneration));
  assert.equal(p.verifyExperimentalMessage(origin,"alice",2,parsed,own,now,generation),false);
  const updated={...req,roomId:newRoom};
  const updatedSignature=sign(null,Buffer.from(c.experimentalMessageStatement(origin,"alice",2,updated)),privateKey).toString("base64").replace(/=+$/,"");
  const signedNew=c.experimentalMessageRequestSchema.parse({...updated,signature:updatedSignature});
  assert.equal(p.verifyExperimentalMessage(origin,"alice",2,signedNew,own,now,generation),true);
  assert.equal(p.verifyExperimentalMessage(origin,"alice",2,signedNew,own,now,newGeneration),false);
  assert.throws(()=>p.experimentalRoomFor(origin,"alice","bob","invalid"));
  for(const changed of [{...parsed,peerAccountId:"other"},{...parsed,roomId:p.experimentalRoomFor(origin,"alice","other")},{...parsed,content:{...parsed.content,ciphertext:"Y2hhbmdlZA"}},{...parsed,recipients:[{...parsed.recipients[0],curve25519:key(5)}]}]) assert.equal(p.verifyExperimentalMessage(origin,"alice",2,changed,own,now),false);
  assert.equal(p.verifyExperimentalMessage(origin,"alice",3,parsed,own,now),false);
  assert.equal(p.verifyExperimentalMessage(origin,"alice",2,parsed,{...own,revokedAt:now},now),false);
  assert.equal(p.verifyExperimentalMessage(origin,"alice",2,parsed,own,now+60001),false);
  assert.equal(c.experimentalMessageRequestSchema.safeParse({...parsed,text:"plaintext"}).success,false);
  assert.equal(c.experimentalMessageRequestSchema.safeParse({...parsed,content:{...parsed.content,body:"plaintext"}}).success,false);
  assert.equal(c.experimentalMessageRequestSchema.safeParse({...parsed,recipients:[parsed.recipients[0],parsed.recipients[0]]}).success,false);
  assert.equal(c.experimentalMessageIdentity(origin,"alice",parsed),c.experimentalMessageIdentity(origin,"alice",{...parsed,timestamp:now+1,nonce:"c".repeat(64)}));
});


test("history validation scopes events to the exact recipient and enforces monotone cursors",()=>{
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,""),now=Date.now();
  const own={deviceId:"bob-device",ed25519:key(1),curve25519:key(2)};
  const room=p.experimentalRoomFor("https://fixture.example","alice","bob");
  const event={eventId:"a".repeat(32),roomId:room,senderAccountId:"alice",peerAccountId:"bob",senderDeviceId:"alice-device",content:{algorithm:"m.megolm.v1.aes-sha2",ciphertext:"Y2lwaGVydGV4dA",device_id:"alice-device",sender_key:key(3),session_id:key(4)},recipients:[own],createdAt:now,queuedAt:now,expiresAt:now+c.EXPERIMENTAL_MESSAGE_RETENTION_MS,sequence:1,fingerprint:"b".repeat(64),proof:{authVersion:2,timestamp:now,nonce:"c".repeat(64),signature:Buffer.alloc(64,5).toString("base64").replace(/=+$/,"")}};
  const check=(e,after=0,nextAfter=1)=>c.validateExperimentalHistory({events:e,hasMore:false,nextAfter},room,"bob","alice",own,after,now);
  assert.equal(check([event]).events.length,1);
  assert.equal(c.reconstructExperimentalSend(event).deviceId,"alice-device");
  assert.throws(()=>check([{...event,recipients:[{...own,curve25519:key(7)}]}]));
  assert.throws(()=>check([{...event,roomId:p.experimentalRoomFor("https://fixture.example","alice","other")}]));
  assert.throws(()=>check([event,event]));
  assert.throws(()=>check([event],1));
  assert.throws(()=>check([event],0,2));
  assert.throws(()=>check([{...event,expiresAt:now}]));
  assert.equal(c.testMessageContent.safeParse({msgtype:"m.text",body:"test",chatplus_event_id:event.eventId}).success,true);
  assert.equal(c.testMessageContent.safeParse({msgtype:"m.text",body:"test",chatplus_event_id:event.eventId,extra:"unexpected"}).success,false);
});


test("ciphertext wakeup event has a fixed content-free schema and exact account channel",()=>{
  const w=load("src/lib/e2ee/wakeup-contract.ts");
  assert.equal(w.e2eeWakeupChannel("alice"),"private-e2ee-wakeup__alice");
  assert.equal(w.isOwnE2eeWakeupChannel("private-e2ee-wakeup__alice","alice"),true);
  assert.equal(w.isOwnE2eeWakeupChannel("private-e2ee-wakeup__alice__bob","alice"),false);
  assert.equal(w.isOwnE2eeWakeupChannel("private-e2ee-wakeup__alice__bob","alice__bob"),true);
  assert.throws(()=>w.e2eeWakeupChannel("alice:other"));
  assert.equal(w.e2eeWakeupSchema.safeParse({version:1}).success,true);
  for(const field of ["text","ciphertext","roomId","eventId","senderId","sequence","mediaUrl"])assert.equal(w.e2eeWakeupSchema.safeParse({version:1,[field]:"forbidden"}).success,false);
});

test("experimental message route publishes only after new durable send and never fails accepted send on provider failure",async()=>{
  const w=load("src/lib/e2ee/wakeup-contract.ts");
  const now=Date.now(),key=Buffer.alloc(32,1).toString("base64").replace(/=+$/,"");
  const eventId="a".repeat(32);
  const request={action:"send",deviceId:"alice-device",peerAccountId:"bob",roomId:p.experimentalRoomFor("https://fixture.example","alice","bob"),timestamp:now,nonce:"b".repeat(64),signature:Buffer.alloc(64,2).toString("base64").replace(/=+$/,""),eventId,createdAt:now,recipients:[{deviceId:"bob-device",ed25519:key,curve25519:key}],content:{algorithm:"m.megolm.v1.aes-sha2",ciphertext:"Y2lwaGVydGV4dA",device_id:"alice-device",sender_key:key,session_id:key}};
  let status=1,duplicate=false,failure=false,commits=0,roomAllowed=true;
  const triggers=[];
  const flags=["E2EE_KEY_DISTRIBUTION_ENABLED","E2EE_DEVICE_EVENTS_ENABLED","E2EE_EXPERIMENTAL_MESSAGES_ENABLED"];
  const old=Object.fromEntries(flags.map(k=>[k,process.env[k]]));
  try{
    for(const k of flags)process.env[k]="true";
    const route=load("src/app/api/e2ee/experimental-messages/route.ts",{
      "next-auth":{getServerSession:async()=>({user:{id:"alice",authVersion:2}})},
      "@/lib/auth":{authOptions:{}},
      "@/lib/ratelimit":{rateLimit:async()=>({success:true})},
      "@/lib/e2ee/device-policy":{deviceRegistryOrigin:()=>"https://fixture.example"},
      "@/lib/e2ee/staging-cutover-policy":load("src/lib/e2ee/staging-cutover-policy.ts"),
      "@/lib/e2ee/message-contract":c,
      "@/lib/e2ee/message-store":{getExperimentalRoomContext:async(_o,_a,peer)=>roomAllowed?{peerAccountId:peer,generation:"",roomId:request.roomId}:null,processExperimentalMessage:async(_a,_v,_o,body)=>{commits++;return {status,body:body.action==="send"?{eventId,sequence:1,duplicate}:{events:[],nextAfter:0,hasMore:false}}}},
      "@/lib/e2ee/wakeup-contract":w,
      "@/lib/pusher":{pusherServer:{trigger:async(...args)=>{assert.ok(commits>0);triggers.push(args);if(failure)throw Error("provider offline")}}},
    });
    const post=body=>route.POST(new Request("https://fixture.example/api/e2ee/experimental-messages",{method:"POST",headers:{"Content-Type":"application/json",origin:"https://fixture.example"},body:JSON.stringify(body)}));
    const get=peer=>route.GET(new Request("https://fixture.example/api/e2ee/experimental-messages?peerAccountId="+peer));
    const previousEnv=process.env.VERCEL_ENV;
    try{
      process.env.VERCEL_ENV="production";
      assert.equal((await get("bob")).status,200);
      assert.equal((await post(request)).status,403);
      assert.equal(commits,0);
    }finally{
      if(previousEnv===undefined)delete process.env.VERCEL_ENV;else process.env.VERCEL_ENV=previousEnv;
    }
    assert.equal((await get("bob")).status,200);
    assert.equal((await get("alice")).status,400);
    roomAllowed=false;
    assert.equal((await get("bob")).status,403);
    roomAllowed=true;
    assert.equal((await post(request)).status,202);
    assert.deepEqual(triggers,[["private-e2ee-wakeup__bob","experimental_ciphertext_pending",{version:1}]]);
    duplicate=true;
    assert.equal((await post(request)).status,202);
    assert.equal(triggers.length,1);
    duplicate=false;status=0;
    assert.equal((await post(request)).status,403);
    assert.equal(triggers.length,1);
    status=1;failure=true;
    assert.equal((await post(request)).status,202);
    assert.equal(triggers.length,2);
    const {eventId:ignored,createdAt,recipients,content,...proof}=request;
    assert.equal((await post({...proof,action:"history",after:0})).status,200);
    assert.equal(triggers.length,2);
    const multi={...request,ownRecipients:[{deviceId:"alice-sibling",ed25519:key,curve25519:key}]};
    assert.equal((await post(multi)).status,202);
    assert.deepEqual(triggers.slice(2),[["private-e2ee-wakeup__bob","experimental_ciphertext_pending",{version:1}],["private-e2ee-wakeup__alice","experimental_ciphertext_pending",{version:1}]]);
    duplicate=true;
    assert.equal((await post(multi)).status,202);
    assert.equal(triggers.length,4);
  }finally{for(const [k,v] of Object.entries(old)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
});


test("experimental message store checks Redis time before nonce consumption and uses signed request timestamp",()=>{
  const source=fs.readFileSync("src/lib/e2ee/message-store.ts","utf8");
  const lua=source.match(/const experimentalMessageAtomic = `([\s\S]*?)`/)[1];
  const freshness=lua.indexOf("math.abs(now-signedAt)>60000");
  const nonce=lua.indexOf('redis.call("SET",KEYS[7],"1","EX",180,"NX")');
  const prune=lua.indexOf('redis.call("HDEL",KEYS[8]');
  assert.match(lua,/redis\.call\("TIME"\)/);
  assert.ok(freshness>=0 && nonce>freshness && prune>nonce);
  assert.match(lua,/record\.queuedAt=now/);
  assert.match(source,/request\.action,String\(request\.timestamp\),request\.roomId/);
});


test("sibling ciphertext audience is explicitly signed and cannot be added to legacy history",()=>{
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const key=n=>Buffer.alloc(32,n).toString("base64").replace(/=+$/,"");
  const own={deviceId:"alice-device",ed25519:Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/,""),curve25519:key(1),revokedAt:null};
  const sibling={deviceId:"alice-sibling",ed25519:key(2),curve25519:key(3)};
  const origin="https://fixture.example",now=Date.now(),room=p.experimentalRoomFor(origin,"alice","bob");
  const base={action:"send",deviceId:own.deviceId,peerAccountId:"bob",roomId:room,timestamp:now,nonce:"a".repeat(64),eventId:"b".repeat(32),createdAt:now,recipients:[{deviceId:"bob-device",ed25519:key(4),curve25519:key(5)}],content:{algorithm:"m.megolm.v1.aes-sha2",ciphertext:"Y2lwaGVydGV4dA",device_id:own.deviceId,sender_key:own.curve25519,session_id:key(6)}};
  const signed=req=>c.experimentalMessageRequestSchema.parse({...req,signature:sign(null,Buffer.from(c.experimentalMessageStatement(origin,"alice",2,req)),privateKey).toString("base64").replace(/=+$/,"")});
  const legacy=signed(base),multi=signed({...base,ownRecipients:[sibling]});
  assert.equal(p.verifyExperimentalMessage(origin,"alice",2,multi,own,now),true);
  assert.equal(p.verifyExperimentalMessage(origin,"alice",2,{...legacy,ownRecipients:[sibling]},own,now),false);
  assert.equal(p.verifyExperimentalMessage(origin,"alice",2,{...multi,ownRecipients:[]},own,now),false);
  assert.notEqual(c.experimentalMessageIdentity(origin,"alice",legacy),c.experimentalMessageIdentity(origin,"alice",multi));
  assert.equal(p.verifyExperimentalMessage(origin,"alice",2,signed({...base,ownRecipients:[{deviceId:own.deviceId,ed25519:own.ed25519,curve25519:own.curve25519}]}),own,now),false);
  const event={eventId:base.eventId,roomId:room,senderAccountId:"alice",peerAccountId:"bob",senderDeviceId:own.deviceId,content:base.content,recipients:base.recipients,ownRecipients:[sibling],createdAt:now,queuedAt:now,expiresAt:now+c.EXPERIMENTAL_MESSAGE_RETENTION_MS,sequence:1,fingerprint:"c".repeat(64),proof:{authVersion:2,timestamp:now,nonce:base.nonce,signature:multi.signature}};
  const check=(e,reader=sibling)=>c.validateExperimentalHistory({events:[e],hasMore:false,nextAfter:1},room,"alice","bob",reader,0,now);
  assert.equal(check(event).events.length,1);
  assert.deepEqual(c.reconstructExperimentalSend(event).ownRecipients,[sibling]);
  assert.throws(()=>check({...event,ownRecipients:undefined}));
  assert.throws(()=>check(event,{...sibling,deviceId:"new-device"}));
  assert.throws(()=>check(event,{...sibling,ed25519:key(7)}));
});
