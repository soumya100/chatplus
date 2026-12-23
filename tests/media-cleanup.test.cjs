const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/group-api-harness.cjs");

const cleanup = h.loadRoute("src/app/api/maintenance/media-cleanup/route.ts");
const upload = h.loadRoute("src/app/api/upload/route.ts");
const send = h.loadRoute("src/app/api/message/send/route.ts");
const expiryCleanup = h.loadRoute("src/app/api/cron/cleanup-expired-messages/route.ts");
const redisHealth = h.loadRoute("src/app/api/health/redis/route.ts");

const oldSecret = process.env.CRON_SECRET;
process.env.CRON_SECRET = "test-cron-secret";
const responseData = async response => ({ status: response.status, data: await response.json() });

test.after(() => {
  if (oldSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = oldSecret;
});

test("expiry cleanup: rejects forged Blob hostnames without calling Blob deletion", async () => {
  h.reset();
  const oldSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = "test-cron-secret";
  try {
    const forged = "https://evil.example/.public.blob.vercel-storage.com/expired.png";
    const message = { id: "expired-1", senderId: "owner", text: "", timestamp: Date.now() - 10000, expiresAt: Date.now() - 1000, mediaUrl: forged, mediaType: "image" };
    const raw = JSON.stringify(message);
    h.seedZsetEntry("chat:owner--member:messages", message.timestamp, raw);
    h.seedZsetEntry("chat:expiring", message.expiresAt, { chatKey: "chat:owner--member:messages", messageId: message.id, raw });
    const result = await responseData(await expiryCleanup.GET(new Request("http://localhost/api/cron/cleanup-expired-messages", {
      headers: { authorization: "Bearer test-cron-secret" },
    })));
    assert.equal(result.status, 200);
    assert.deepEqual(h.blobCalls, [], "an attacker-controlled URL must never reach Blob deletion");
    assert.equal(h.getZset("chat:owner--member:messages").length, 0, "the expired message record is still removed");
  } finally {
    if (oldSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = oldSecret;
  }
});


test("Redis health probe requires the cron secret and reports only aggregate queue state", async () => {
  h.reset();
  const unauthorized = await redisHealth.GET(new Request("http://localhost/api/health/redis"));
  assert.equal(unauthorized.status, 401);
  const result = await responseData(await redisHealth.GET(new Request("http://localhost/api/health/redis", {
    headers: { authorization: "Bearer test-cron-secret" },
  })));
  assert.equal(result.status, 200);
  assert.equal(result.data.status, "ok");
  assert.equal(result.data.redis, "reachable");
  assert.deepEqual(result.data.queues, { expiry: 0, mediaCleanup: 0, mediaOrphans: 0 });
  assert.equal(JSON.stringify(result.data).includes("owner"), false);
});

test("media cleanup: scheduled endpoint rejects unauthenticated callers", async () => {
  h.reset();
  const result = await cleanup.GET(new Request("http://localhost/api/maintenance/media-cleanup"));
  assert.equal(result.status, 401);
});

function completion(url,verified=true,metadata={userId:"owner",chatId:"owner--member",purpose:"legacy-chat-attachment-v1"}){
  return upload.POST(new Request("http://localhost/api/upload",{
    method:"POST",
    headers:{"content-type":"application/json",...(verified?{"x-fixture-provider-verified":"1"}:{})},
    body:JSON.stringify({type:"blob.upload-completed",payload:{blob:{url},tokenPayload:JSON.stringify(metadata)}})
  }));
}

test("upload: verified completed but unclaimed uploads enter the orphan index once",async()=>{
  h.reset({session:null});
  const url="https://bucket.public.blob.vercel-storage.com/abandoned.png";
  assert.equal((await completion(url,false)).status,400);
  assert.equal((await completion(url,true,{userId:"owner"})).status,400);
  assert.equal((await completion(url)).status,200);
  const score=await h.db.zscore("media:orphans",url);
  assert.equal((await completion(url)).status,200);
  assert.equal(await h.db.zscore("media:orphans",url),score);
  assert.deepEqual(await h.db.zrange("media:orphans",0,-1),[url]);
});

test("upload: verified callbacks reject foreign and nonlegacy blob namespaces",async()=>{
  h.reset();
  for(const url of [
    "https://evil.example/.public.blob.vercel-storage.com/file.png",
    "https://evil.public.blob.vercel-storage.com.attacker.example/file.png",
    "https://evil.example/?next=.public.blob.vercel-storage.com/file.png",
    "https://user@bucket.public.blob.vercel-storage.com/file.png",
    "http://bucket.public.blob.vercel-storage.com/file.png",
    "https://bucket.public.blob.vercel-storage.com/community-encrypted/file.bin",
    "https://bucket.public.blob.vercel-storage.com/e2ee/file.bin"
  ])assert.equal((await completion(url)).status,400);
  assert.deepEqual(await h.db.zrange("media:orphans",0,-1),[]);
});

test("message send: attaching an uploaded Blob removes its orphan marker atomically", async () => {
  h.reset();
  h.seedSet("user:owner:friends", ["member"]);
  h.seedSet("user:member:friends", ["owner"]);
  const url = "https://bucket.public.blob.vercel-storage.com/attached.png";
  await h.db.zadd("media:orphans", { score: Date.now(), member: url });
  const response = await send.POST(new Request("http://localhost/api/message/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chatId: "owner--member", text: "", mediaUrl: url, mediaType: "image", requestId: "attach-orphan-0001" }),
  }));
  assert.equal(response.status, 200);
  assert.equal((await h.db.zrange("media:orphans", 0, -1)).length, 0);
});

test("media cleanup: ignores forged hostnames and removes their invalid jobs", async () => {
  h.reset();
  const forged = "https://evil.example/.public.blob.vercel-storage.com/not-owned.png";
  const record = JSON.stringify({ url: forged, queuedAt: Date.now() });
  await h.db.zadd("media:cleanup", { score: Date.now(), member: record });
  await h.db.zadd("media:orphans", { score: Date.now() - 8 * 24 * 60 * 60 * 1000, member: forged });

  const result = await responseData(await cleanup.GET(new Request("http://localhost/api/maintenance/media-cleanup", {
    headers: { authorization: "Bearer test-cron-secret" },
  })));
  assert.equal(result.status, 200);
  assert.deepEqual(h.blobCalls, [], "untrusted URLs must never be sent to Blob deletion");
  assert.equal((await h.db.zrange("media:cleanup", 0, -1)).length, 0);
  assert.equal((await h.db.zrange("media:orphans", 0, -1)).length, 0);
});

test("media cleanup: retries deleted-message jobs and aged abandoned uploads", async () => {
  h.reset();
  const deletedUrl = "https://bucket.public.blob.vercel-storage.com/deleted.pdf";
  const orphanUrl = "https://bucket.public.blob.vercel-storage.com/abandoned.pdf";
  const cleanupRecord = JSON.stringify({ url: deletedUrl, queuedAt: Date.now() });
  await h.db.zadd("media:cleanup", { score: Date.now(), member: cleanupRecord });
  await h.db.zadd("media:orphans", { score: Date.now() - 8 * 24 * 60 * 60 * 1000, member: orphanUrl });

  const result = await responseData(await cleanup.GET(new Request("http://localhost/api/maintenance/media-cleanup", {
    headers: { authorization: "Bearer test-cron-secret" },
  })));
  assert.equal(result.status, 200);
  assert.equal(result.data.deleted, 2);
  assert.deepEqual(h.blobCalls.sort(), [deletedUrl, orphanUrl].sort());
  assert.equal(h.getZset("media:cleanup").length, 0);
  assert.equal((await h.db.zrange("media:orphans", 0, -1)).length, 0);
});

test("community attachment expiry cleanup: retry storage failures, skip future objects and reject foreign URLs", async () => {
  h.reset();
  const expired="https://bucket.public.blob.vercel-storage.com/community-encrypted/expired.bin";
  const future="https://bucket.public.blob.vercel-storage.com/community-encrypted/future.bin";
  const foreign="https://evil.example/community-encrypted/forged.bin";
  for (const [url,score] of [[expired,Date.now()-1000],[future,Date.now()+60000],[foreign,Date.now()-1000]]) {
    await h.db.zadd("community:attachment-expiry",{score,member:url});
  }
  const run=()=>cleanup.GET(new Request("http://localhost/api/maintenance/media-cleanup",{headers:{authorization:"Bearer test-cron-secret"}}));
  h.setBlobFailure(true);
  const failure=await responseData(await run());
  assert.equal(failure.data.failed,1);
  assert.deepEqual(h.blobCalls,[expired]);
  assert.deepEqual((await h.db.zrange("community:attachment-expiry",0,-1)).sort(),[expired,future].sort());
  h.setBlobFailure(false);
  const retry=await responseData(await run());
  assert.equal(retry.data.deleted,1);
  assert.equal(retry.data.failed,0);
  assert.deepEqual(await h.db.zrange("community:attachment-expiry",0,-1),[future]);
});


test("late provider callback cannot reindex a previously attached legacy upload",async()=>{
  h.reset();
  h.seedSet("user:owner:friends",["member"]);
  h.seedSet("user:member:friends",["owner"]);
  const url="https://bucket.public.blob.vercel-storage.com/late.png";
  assert.equal((await send.POST(h.request({chatId:"owner--member",text:"",mediaUrl:url,mediaType:"image"}))).status,200);
  assert.equal((await completion(url)).status,200);
  assert.deepEqual(await h.db.zrange("media:orphans",0,-1),[]);
});

test("orphan cleanup claim excludes concurrent message attachment and survives storage outage",async()=>{
  h.reset();
  h.seedSet("user:owner:friends",["member"]);
  h.seedSet("user:member:friends",["owner"]);
  const url="https://bucket.public.blob.vercel-storage.com/old.png";
  await h.db.zadd("media:orphans",{score:Date.now()-8*24*60*60*1000,member:url});
  h.setBlobFailure(true);
  const run=()=>cleanup.GET(new Request("http://localhost/api/maintenance/media-cleanup",{headers:{authorization:"Bearer test-cron-secret"}}));
  assert.equal((await responseData(await run())).data.failed,1);
  assert.equal((await send.POST(h.request({chatId:"owner--member",text:"",mediaUrl:url,mediaType:"image"}))).status,409);
  assert.equal(h.getDirectMessages().length,0);
  h.setBlobFailure(false);
  assert.equal((await responseData(await run())).data.deleted,1);
  assert.equal((await completion(url)).status,200);
  assert.deepEqual(await h.db.zrange("media:orphans",0,-1),[]);
  assert.equal((await send.POST(h.request({chatId:"owner--member",text:"",mediaUrl:url,mediaType:"image"}))).status,409);
});


test("expiry cleanup defers reserved aliases and rejects encrypted storage namespaces",async()=>{
  h.reset();
  const {conversationPolicyKey}=h.loadRoute("src/lib/e2ee/conversation-policy.ts");
  const now=Date.now(),url="https://bucket.public.blob.vercel-storage.com/ordinary.png";
  const seed=(chatKey,id,mediaUrl)=>{
    const message={id,senderId:"owner",text:"legacy",timestamp:now-5000,expiresAt:now-1000,mediaUrl};
    const raw=JSON.stringify(message);
    h.seedZsetEntry(chatKey,message.timestamp,raw);
    h.seedZsetEntry("chat:expiring",message.expiresAt,{chatKey,messageId:id,raw});
  };
  seed("chat:owner--member:messages","a",url);
  seed("chat:member--owner:messages","b",url);
  seed("chat:group--g1:messages","c",url);
  seed("chat:group--g2:messages","d","https://bucket.public.blob.vercel-storage.com/e2ee/secret.bin");
  seed("e2ee:other:messages","e",url);
  h.seedKv(conversationPolicyKey("owner--member"),"reserved");
  const run=path=>new Request("http://localhost"+path,{headers:{authorization:"Bearer test-cron-secret"}});
  const result=await responseData(await expiryCleanup.GET(run("/api/cron/cleanup-expired-messages")));
  assert.equal(result.status,200);
  assert.equal(result.data.deleted,2);
  assert.equal(result.data.deferred,2);
  assert.equal(result.data.queuedMedia,1);
  assert.equal(h.getZset("chat:owner--member:messages").length,1);
  assert.equal(h.getZset("chat:member--owner:messages").length,1);
  assert.equal(h.getZset("e2ee:other:messages").length,1);
  assert.deepEqual(h.blobCalls,[]);
  assert.equal(h.getZset("media:cleanup").length,1);
  h.seedKv(conversationPolicyKey("group--g1"),"reserved");
  const maintenance=await responseData(await cleanup.GET(run("/api/maintenance/media-cleanup")));
  assert.equal(maintenance.data.deferred,1);
  assert.equal(h.getZset("media:cleanup").length,1);
  assert.deepEqual(h.blobCalls,[]);
});

test("expiry commit rechecks reservation after reading the message",async()=>{
  h.reset();
  const {conversationPolicyKey}=h.loadRoute("src/lib/e2ee/conversation-policy.ts");
  const now=Date.now(),chatKey="chat:owner--member:messages";
  const msg={id:"race",text:"legacy",senderId:"owner",timestamp:now-5000,expiresAt:now-1000,mediaUrl:"https://bucket.public.blob.vercel-storage.com/race.png"};
  const raw=JSON.stringify(msg);
  h.seedZsetEntry(chatKey,msg.timestamp,raw);
  h.seedZsetEntry("chat:expiring",msg.expiresAt,{chatKey,messageId:msg.id,raw});
  h.setScriptRaceHook((script,keys,args)=>{if(script.includes("chatplus-legacy-expiry-v1")&&args[3]==="expire")h.seedKv(conversationPolicyKey("owner--member"),"reserved");});
  const result=await responseData(await expiryCleanup.GET(new Request("http://localhost/api/cron/cleanup-expired-messages",{headers:{authorization:"Bearer test-cron-secret"}})));
  assert.equal(result.status,200);
  assert.equal(result.data.deleted,0);
  assert.equal(result.data.deferred,1);
  assert.equal(h.getZset(chatKey).length,1);
  assert.equal(h.getZset("media:cleanup").length,0);
  assert.deepEqual(h.blobCalls,[]);
});

test("legacy maintenance excludes encrypted namespaces including encoded aliases",async()=>{
  h.reset();
  for(const path of ["e2ee/secret.bin","community-encrypted/secret.bin","%65%32%65%65/secret.bin","e2ee%2fsecret.bin","community-encrypted%2fsecret.bin","E2EE/secret.bin"]){
    await h.db.zadd("media:cleanup",{score:Date.now()-1,member:JSON.stringify({url:"https://bucket.public.blob.vercel-storage.com/"+path,queuedAt:Date.now()})});
  }
  const result=await responseData(await cleanup.GET(new Request("http://localhost/api/maintenance/media-cleanup",{headers:{authorization:"Bearer test-cron-secret"}})));
  assert.equal(result.status,200);
  assert.equal(result.data.deleted,0);
  assert.deepEqual(h.blobCalls,[]);
  assert.equal(h.getZset("media:cleanup").length,0);
});


test("shared tracked attachments survive deletion until the final reference is removed",async()=>{
  h.reset();
  h.seedSet("user:owner:friends",["member"]);
  h.seedSet("user:member:friends",["owner"]);
  const remove=h.loadRoute("src/app/api/message/delete/route.ts");
  const {legacyMediaStateKey}=h.loadRoute("src/lib/legacy-media-state.ts");
  const url="https://bucket.public.blob.vercel-storage.com/shared.png";
  const add=()=>send.POST(h.request({chatId:"owner--member",text:"",mediaUrl:url,mediaType:"image"}));
  const a=await add(),b=await add();
  assert.equal(a.status,200);assert.equal(b.status,200);
  const first=await a.json(),second=await b.json();
  const refs=legacyMediaStateKey(url)+":refs";
  assert.equal(h.getSetMembers(refs).length,2);
  assert.equal((await remove.POST(h.request({chatId:"owner--member",messageId:first.id}))).status,200);
  assert.deepEqual(h.blobCalls,[]);
  assert.equal(h.getSetMembers(refs).length,1);
  assert.equal((await remove.POST(h.request({chatId:"owner--member",messageId:second.id}))).status,200);
  assert.equal(h.getSetMembers(refs).length,0);
  assert.deepEqual(h.blobCalls,[url]);
  assert.equal((await add()).status,409,"cleanup claim must reject a later attachment");
});

test("deferred media deletion claim serializes with a new attachment",async()=>{
  h.reset();
  h.seedSet("user:owner:friends",["member"]);
  h.seedSet("user:member:friends",["owner"]);
  const url="https://bucket.public.blob.vercel-storage.com/cleanup-race.png";
  const job=JSON.stringify({url,queuedAt:Date.now()-1});
  await h.db.zadd("media:cleanup",{score:Date.now()-1,member:job});
  h.setBlobFailure(true);
  const run=()=>cleanup.GET(new Request("http://localhost/api/maintenance/media-cleanup",{headers:{authorization:"Bearer test-cron-secret"}}));
  assert.equal((await responseData(await run())).data.failed,1);
  assert.equal((await send.POST(h.request({chatId:"owner--member",text:"",mediaUrl:url,mediaType:"image"}))).status,409);
  h.setBlobFailure(false);
  assert.equal((await responseData(await run())).data.deleted,1);
  assert.equal((await responseData(await run())).data.deleted,0);
});


test("unverified attachment index blocks immediate and scheduled legacy deletion without blocking message tombstones",async()=>{
  h.reset({mediaIndexVerified:false});
  h.seedSet("user:owner:friends",["member"]);
  h.seedSet("user:member:friends",["owner"]);
  const remove=h.loadRoute("src/app/api/message/delete/route.ts");
  const url="https://bucket.public.blob.vercel-storage.com/historical.png";
  const orphan="https://bucket.public.blob.vercel-storage.com/orphan-unverified.png";
  h.setDirectMessages([{id:"history",senderId:"owner",receiverId:"member",text:"",timestamp:1000,mediaUrl:url}]);
  await h.db.zadd("media:orphans",{score:Date.now()-8*24*60*60*1000,member:orphan});
  assert.equal((await remove.POST(h.request({chatId:"owner--member",messageId:"history"}))).status,200);
  assert.equal(h.getDirectMessages()[0].isDeleted,true);
  assert.equal(h.getZset("media:cleanup").length,1);
  const pending=h.getZset("media:cleanup")[0];
  await h.db.zadd("media:cleanup",{score:Date.now()-1,member:pending.value});
  const run=()=>cleanup.GET(new Request("http://localhost/api/maintenance/media-cleanup",{headers:{authorization:"Bearer test-cron-secret"}}));
  assert.equal((await responseData(await run())).data.deferred,2);
  assert.deepEqual(h.blobCalls,[]);
  assert.equal(h.getZset("media:cleanup").length,1);
  assert.deepEqual(await h.db.zrange("media:orphans",0,-1),[orphan],"unverified index must retain the exact orphan URL");
  h.seedKv("media:legacy-reference-index:v1","unexpected");
  await h.db.zadd("media:cleanup",{score:Date.now()-1,member:pending.value});
  assert.equal((await responseData(await run())).data.deferred,2);
  assert.deepEqual(h.blobCalls,[]);
  assert.deepEqual(await h.db.zrange("media:orphans",0,-1),[orphan]);
  assert.equal(h.getZset("media:cleanup").length,1);
});


test("strict attachment ownership requires verified completion, binds the uploader and conversation, and preserves retry",async()=>{
  const old=process.env.LEGACY_MEDIA_OWNERSHIP_ENFORCED;
  process.env.LEGACY_MEDIA_OWNERSHIP_ENFORCED="true";
  try{
    h.reset();
    h.seedSet("user:owner:friends",["member","other"]);
    h.seedSet("user:member:friends",["owner"]);
    h.seedSet("user:other:friends",["owner"]);
    const url="https://bucket.public.blob.vercel-storage.com/verified.png";
    const payload={chatId:"owner--member",text:"",mediaUrl:url,mediaType:"image",requestId:"ownership-retry-1"};
    const post=(overrides={})=>send.POST(h.request({...payload,...overrides}));
    const pending=await post();
    assert.equal(pending.status,409);
    assert.equal(pending.headers.get("Retry-After"),"3");
    assert.equal(h.getDirectMessages().length,0);
    assert.equal((await completion(url,false)).status,400);
    assert.equal((await post()).status,409);
    assert.equal((await completion(url)).status,200);
    assert.equal((await completion(url,true,{userId:"member",chatId:"owner--member",purpose:"legacy-chat-attachment-v1"})).status,400);
    h.setSession("member");
    assert.equal((await post()).status,403);
    h.setSession("owner");
    assert.equal((await post({chatId:"owner--other"})).status,403);
    assert.equal((await post({mediaUrl:"https://evil.example/file.png"})).status,403);
    const success=await post({chatId:"member--owner"});
    assert.equal(success.status,200);
    const message=await success.json();
    assert.equal((await (await post({chatId:"member--owner"})).json()).id,message.id);
    assert.equal(h.getDirectMessages("member","owner").length,1);
  }finally{if(old===undefined)delete process.env.LEGACY_MEDIA_OWNERSHIP_ENFORCED;else process.env.LEGACY_MEDIA_OWNERSHIP_ENFORCED=old;}
});

test("strict forwarding requires accessible matching live source and atomically rechecks source membership and policy",async()=>{
  const old=process.env.LEGACY_MEDIA_OWNERSHIP_ENFORCED;
  process.env.LEGACY_MEDIA_OWNERSHIP_ENFORCED="true";
  try{
    const url="https://bucket.public.blob.vercel-storage.com/forwarded.png";
    const {conversationPolicyKey}=h.loadRoute("src/lib/e2ee/conversation-policy.ts");
    const source={id:"source",senderId:"member",receiverId:"owner",text:"fixture",timestamp:1000,mediaUrl:url,mediaType:"image"};
    const payload={chatId:"owner--other",text:"fixture",mediaUrl:url,mediaType:"image",forwardedFrom:{chatId:"owner--member",messageId:"source"}};
    const generation=h.loadRoute("src/lib/e2ee/friendship-generation.ts").friendshipGenerationKey("owner","member");
    for(const scenario of ["no-access","wrong-url","deleted","expired","reserved","membership-race","reciprocal-race","generation-race","suspension-race","policy-race","row-race","wrong-audience","allowed"]){
      h.reset();
      h.seedSet("user:owner:friends",scenario==="no-access"?["other"]:["member","other"]);
      h.seedSet("user:other:friends",["owner"]);
      h.seedSet("user:member:friends",["owner"]);
      h.seedKv(generation,"a".repeat(64));
      h.setDirectMessages([{...source,...(scenario==="wrong-url"?{mediaUrl:url+"x"}:scenario==="deleted"?{isDeleted:true}:scenario==="expired"?{expiresAt:1}:scenario==="wrong-audience"?{receiverId:"other"}:{})}]);
      if(scenario==="reserved")h.seedKv(conversationPolicyKey("owner--member"),"reserved");
      h.setScriptRaceHook(script=>{
        if(!script.includes("chat-message-idempotency-v1"))return;
        if(scenario==="membership-race")h.seedSet("user:owner:friends",["other"]);
        if(scenario==="reciprocal-race")h.seedSet("user:member:friends",[]);
        if(scenario==="generation-race")h.seedKv(generation,"b".repeat(64));
        if(scenario==="suspension-race")h.setUser("member",{suspendedAt:123});
        if(scenario==="policy-race")h.seedKv(conversationPolicyKey("owner--member"),"reserved");
        if(scenario==="row-race")h.setDirectMessages([{...source,isDeleted:true}]);
      });
      const response=await send.POST(h.request(payload));
      assert.equal(response.status,scenario==="allowed"?200:403,scenario);
      assert.equal(h.getDirectMessages("owner","other").length,scenario==="allowed"?1:0,scenario);
      if(scenario!=="allowed")assert.equal(h.pusherEvents.length,0);
    }
  }finally{if(old===undefined)delete process.env.LEGACY_MEDIA_OWNERSHIP_ENFORCED;else process.env.LEGACY_MEDIA_OWNERSHIP_ENFORCED=old;}
});


test("retired group cleanup releases only archived references and preserves shared attachments",async()=>{
  h.reset({group:{creatorId:"owner",memberIds:["owner"],adminIds:["owner"]}});
  h.seedSet("group:g1:members",["owner"]);
  h.seedSet("user:owner:friends",["member"]);
  h.seedSet("user:member:friends",["owner"]);
  const url="https://bucket.public.blob.vercel-storage.com/retired-shared.png";
  const manage=h.loadRoute("src/app/api/group/[groupId]/manage/route.ts");
  const {legacyMediaStateKey}=h.loadRoute("src/lib/legacy-media-state.ts");
  const post=chatId=>send.POST(h.request({chatId,text:"",mediaUrl:url,mediaType:"image"}));
  assert.equal((await post("group--g1")).status,200);
  assert.equal((await post("owner--member")).status,200);
  const refs=legacyMediaStateKey(url)+":refs";
  assert.equal(h.getSetMembers(refs).length,2);
  const result=await manage.POST(h.request({action:"leave"}),{params:Promise.resolve({groupId:"g1"})});
  assert.equal(result.status,200);
  assert.equal(h.getMessages().length,0);
  assert.equal(h.getSetMembers(refs).length,2);
  assert.deepEqual(h.blobCalls,[]);
  const run=()=>cleanup.GET(new Request("http://localhost/api/maintenance/media-cleanup",{headers:{authorization:"Bearer test-cron-secret"}}));
  const cleaned=await responseData(await run());
  assert.equal(cleaned.status,200);
  assert.equal(cleaned.data.retiredRows,1);
  assert.equal(h.getSetMembers(refs).length,1);
  assert.deepEqual(h.blobCalls,[]);
  assert.deepEqual(await h.db.zrange("media:retired-groups",0,-1),[]);
  assert.equal(h.getDirectMessages().length,1);
  assert.notEqual((await post("group--g1")).status,200);
});


test("strict group-source forwarding rejects retired groups, membership races and mismatched audiences",async()=>{
  const old=process.env.LEGACY_MEDIA_OWNERSHIP_ENFORCED;
  process.env.LEGACY_MEDIA_OWNERSHIP_ENFORCED="true";
  try{
    const url="https://bucket.public.blob.vercel-storage.com/group-source.png";
    const payload={chatId:"owner--member",text:"forwarded",mediaUrl:url,mediaType:"image",forwardedFrom:{chatId:"group--g1",messageId:"source"}};
    for(const scenario of ["missing","membership-race","group-race","wrong-audience","allowed"]){
      h.reset(scenario==="missing"?{group:null}:{});
      h.seedSet("group:g1:members",["owner","member"]);
      h.seedSet("user:owner:friends",["member"]);h.seedSet("user:member:friends",["owner"]);
      h.setMessages([{id:"source",senderId:"member",receiverId:scenario==="wrong-audience"?"group--g2":"group--g1",text:"fixture",timestamp:1000,mediaUrl:url}]);
      h.setScriptRaceHook(script=>{
        if(!script.includes("chat-message-idempotency-v1"))return;
        if(scenario==="membership-race")h.seedSet("group:g1:members",["member"]);
        if(scenario==="group-race")h.setGroup(null);
      });
      const response=await send.POST(h.request(payload));
      assert.equal(response.status,scenario==="allowed"?200:403,scenario);
      assert.equal(h.getDirectMessages().length,scenario==="allowed"?1:0);
      if(scenario!=="allowed"){
        assert.equal(h.pusherEvents.length,0);
        assert.deepEqual(h.getHash("user:member:unread"),{});
      }
    }
  }finally{if(old===undefined)delete process.env.LEGACY_MEDIA_OWNERSHIP_ENFORCED;else process.env.LEGACY_MEDIA_OWNERSHIP_ENFORCED=old;}
});
