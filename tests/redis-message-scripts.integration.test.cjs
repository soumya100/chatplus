// NOTE: these integration suites share one disposable Redis database and call
// FLUSHDB per test, so they must never execute concurrently with each other.
// `yarn test:redis` therefore runs node --test with --test-concurrency=1.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
// These integration tests use FLUSHDB, so they only run against an explicitly
// opted-in disposable Redis instance. Never point this at shared/production Redis.
const enabled = Boolean(process.env.REDIS_HOST && process.env.REDIS_INTEGRATION_ALLOW_FLUSHDB === "1");
const host = process.env.REDIS_HOST || "127.0.0.1";
const port = process.env.REDIS_PORT || "6379";

// redis-cli replacement: a minimal in-repo RESP2 client (tests/helpers/
// resp-redis-client.cjs) so the suite needs no OS-provided redis-tools.
const { callRedis } = require("./helpers/resp-redis-client.cjs");

function redis(args) {
  return callRedis(host, Number(port), args, 10_000);
}

function lua(relativePath, constantName) {
  const source = fs.readFileSync(path.join(root, relativePath), "utf8");
  const match = source.match(new RegExp("const\\s+" + constantName + "\\s*=\\s*\\x60([\\s\\S]*?)\\x60"));
  assert.ok(match, "Could not find Lua constant " + constantName + " in " + relativePath);
  return match[1];
}

async function evalLua(script, keys, args) {
  return await redis(["EVAL", script, String(keys.length), ...keys, ...args]);
}

function seedMessage(id, overrides = {}) {
  return JSON.stringify({
    id,
    senderId: "owner",
    text: "hello " + id,
    timestamp: 1000,
    receiverId: "member",
    ...overrides,
  });
}

async function rows(key) {
  const raw = await redis(["ZRANGE", key, "0", "-1"]);
  return raw ? raw.split("\n").map(row => JSON.parse(row)) : [];
}

const CHAT = "chat:test-direct:messages";

test("Redis Lua integration: message send is idempotent and increments unread once", { skip: !enabled }, async () => {
  const script = lua("src/app/api/message/send/route.ts", "atomicPersistMessage");
  await redis(["FLUSHDB"]);
  const idempotencyKey = "message:idempotency:owner:owner--member:req-1";
  const fingerprintKey = idempotencyKey + ":fingerprint";
  const deliveryKey = "chat:test-direct:delivery:outbox";
  const orphanKey = "media:orphans";
  const unreadKey = "user:member:unread";
  const message = seedMessage("server-message-1");
  const fingerprint = "payload-fingerprint-v1";
  const outboxRecord = JSON.stringify({ event: "incoming-message", payload: JSON.parse(message) });
  const args = ["1000", message, "", "", "owner--member", fingerprint, outboxRecord, ""];
  const keys = [idempotencyKey, fingerprintKey, CHAT, "chat:expiring", deliveryKey, orphanKey, unreadKey, "media:state:fixture", "policy:fixture"];

  const first = (await evalLua(script, keys, args)).split("\n");
  const retry = (await evalLua(script, keys, args)).split("\n");
  const collision = (await evalLua(script, keys, [...args.slice(0, 5), "different-payload", outboxRecord, ""])).split("\n");
  assert.equal(Number(first[0]), 1, "first send creates the message");
  assert.equal(Number(retry[0]), 0, "retry returns the previously stored message");
  assert.equal(Number(collision[0]), -1, "a changed payload cannot reuse the same idempotency key");
  assert.equal(JSON.parse(first[1]).id, "server-message-1");
  assert.equal(JSON.parse(retry[1]).id, "server-message-1");
  assert.equal((await rows(CHAT)).length, 1);
  assert.equal((await rows(deliveryKey)).length, 1, "the realtime event remains in the durable outbox");
  assert.equal(Number(await redis(["HGET", unreadKey, "owner--member"])), 1);
  assert.ok(Number(await redis(["TTL", idempotencyKey])) > 0);
});

test("Redis Lua integration: message edit rejects stale senders and applies only owned edits", { skip: !enabled }, async () => {
  const script = lua("src/app/api/message/edit/route.ts", "atomicEdit");
  await redis(["FLUSHDB"]);
  await redis(["ZADD", CHAT, "1000", seedMessage("m1")]);
  await redis(["ZADD", CHAT, "2000", seedMessage("m2", { senderId: "member" })]);
  await redis(["ZADD", CHAT, "3000", seedMessage("sys", { senderId: "system" })]);
  await redis(["ZADD", CHAT, "4000", seedMessage("gone", { isDeleted: true })]);

  const decode = value => JSON.parse(value);

  assert.deepEqual(decode(await evalLua(script, [CHAT,"policy:fixture"], ["missing", "owner", "x"])), { error: "Message not found" });
  assert.deepEqual(decode(await evalLua(script, [CHAT,"policy:fixture"], ["m1", "attacker", "hacked"])), { error: "Forbidden" }, "non-senders must not edit");
  assert.deepEqual(decode(await evalLua(script, [CHAT,"policy:fixture"], ["sys", "owner", "hacked"])), { error: "Message cannot be edited" });
  assert.deepEqual(decode(await evalLua(script, [CHAT,"policy:fixture"], ["gone", "owner", "hacked"])), { error: "Message cannot be edited" });
  assert.deepEqual(decode(await evalLua(script, [CHAT,"policy:fixture"], ["m1", "owner", "   "])), { error: "Message text cannot be empty" });

  const edited = decode(await evalLua(script, [CHAT,"policy:fixture"], ["m1", "owner", "hello edited"]));
  assert.equal(edited.message.text, "hello edited");
  assert.equal(edited.message.isEdited, true);

  const after = await rows(CHAT);
  assert.equal(after.length, 4, "ZREM+ZADD must replace in place, not grow the set");
  const stored = after.find(message => message.id === "m1");
  assert.equal(stored.text, "hello edited");
  assert.equal(stored.isEdited, true);
});

test("Redis Lua integration: message delete strips media fields atomically", { skip: !enabled }, async () => {
  const script = lua("src/app/api/message/delete/route.ts", "atomicDelete");
  await redis(["FLUSHDB"]);
  await redis(["ZADD", CHAT, "1000", seedMessage("m1", { mediaUrl: "https://bucket.public.blob.vercel-storage.com/a.png", mediaType: "image", fileName: "a.png", fileSize: 5, senderImg: "/owner.png" })]);

  assert.deepEqual(JSON.parse(await evalLua(script, [CHAT,"media:cleanup","policy:fixture"], ["m1", "attacker"])), { error: "Forbidden" });
  const cleanupKey = "media:cleanup"
  const deleted = JSON.parse(await evalLua(script, [CHAT, cleanupKey,"policy:fixture","media:state:fixture"], ["m1", "owner", "1700000000000","false",JSON.parse(await redis(["ZRANGE",CHAT,"0","-1"])).mediaUrl]));
  assert.equal(deleted.message.isDeleted, true);
  assert.equal(deleted.message.text, "This message was deleted");
  assert.equal(deleted.message.mediaUrl, undefined);
  assert.equal(deleted.message.fileName, undefined);
  assert.equal(deleted.message.senderImg, undefined);
  assert.equal((await rows(CHAT)).length, 1, "the row is replaced, not duplicated");
  assert.equal((await rows(cleanupKey)).length, 1, "the Blob URL is durably queued for cleanup");
});

test("Redis Lua integration: message react toggles per-user without losing other reactions", { skip: !enabled }, async () => {
  const script = lua("src/app/api/message/react/route.ts", "atomicReact");
  await redis(["FLUSHDB"]);
  await redis(["ZADD", CHAT, "1000", seedMessage("m1", { reactions: { "👍": ["member"] } })]);

  const added = JSON.parse(await evalLua(script, [CHAT,"policy:fixture"], ["m1", "🔥", "owner"]));
  assert.deepEqual(added.reactions, { "👍": ["member"], "🔥": ["owner"] });

  const selfToggle = JSON.parse(await evalLua(script, [CHAT,"policy:fixture"], ["m1", "🔥", "owner"]));
  assert.deepEqual(selfToggle.reactions, { "👍": ["member"] }, "toggling removes only the caller");

  const join = JSON.parse(await evalLua(script, [CHAT,"policy:fixture"], ["m1", "👍", "owner"]));
  assert.deepEqual(join.reactions, { "👍": ["member", "owner"] }, "existing reactions are preserved");

  const removed = JSON.parse(await evalLua(script, [CHAT,"policy:fixture"], ["m1", "👍", "owner"]));
  assert.deepEqual(removed.reactions, { "👍": ["member"] });
});


test("Redis Lua encryption latch atomically blocks plaintext persistence and edit, including existing retries", {skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const send=lua("src/app/api/message/send/route.ts","atomicPersistMessage");
  const edit=lua("src/app/api/message/edit/route.ts","atomicEdit");
  const policy="policy:fixture";
  const keys=["idempotency:fixture","fingerprint:fixture",CHAT,"chat:expiring","outbox:fixture","orphans:fixture","unread:fixture","media:state:fixture",policy];
  const msg=seedMessage("legacy");
  const args=["1000",msg,"","","owner--member","fingerprint",JSON.stringify({payload:msg}),""];
  assert.equal((await evalLua(send,keys,args)).split("\n")[0],"1");
  await redis(["SET",policy,"reserved"]);
  assert.equal(await redis(["TTL",policy]),"-1");
  assert.equal((await evalLua(send,keys,args)).split("\n")[0],"-2");
  assert.equal((await evalLua(send,["new-id","new-fingerprint",...keys.slice(2)],args)).split("\n")[0],"-2");
  assert.deepEqual(JSON.parse(await evalLua(edit,[CHAT,policy],["legacy","owner","plaintext downgrade"])),{error:"PLAINTEXT_POLICY_BLOCKED"});
  assert.equal((await rows(CHAT)).length,1);
  assert.equal((await rows(CHAT))[0].text,"hello legacy");
  assert.equal((await rows("outbox:fixture")).length,1);
  assert.equal(await redis(["HGET","unread:fixture","owner--member"]),"1");
});


test("Redis Lua encryption latch blocks legacy delete, reaction and read atomically",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const remove=lua("src/app/api/message/delete/route.ts","atomicDelete");
  const react=lua("src/app/api/message/react/route.ts","atomicReact");
  const read=lua("src/app/api/message/read/route.ts","atomicLegacyRead");
  const policy="policy:fixture",cleanup="media:cleanup",unread="user:owner:unread";
  const message=seedMessage("m1",{mediaUrl:"https://bucket.public.blob.vercel-storage.com/a.png"});
  await redis(["ZADD",CHAT,"1000",message]);
  await redis(["HSET",unread,"owner--member","2"]);
  await redis(["SET",policy,"reserved"]);
  assert.deepEqual(JSON.parse(await evalLua(remove,[CHAT,cleanup,policy],["m1","owner","1000","false"])),{error:"PLAINTEXT_POLICY_BLOCKED"});
  assert.deepEqual(JSON.parse(await evalLua(react,[CHAT,policy],["m1","👍","owner"])),{error:"PLAINTEXT_POLICY_BLOCKED"});
  assert.equal(Number(await evalLua(read,[unread,policy],["owner--member"])),0);
  assert.deepEqual(await rows(CHAT),[JSON.parse(message)]);
  assert.equal((await rows(cleanup)).length,0);
  assert.equal(await redis(["HGET",unread,"owner--member"]),"2");
  await redis(["DEL",policy]);
  assert.equal(Number(await evalLua(read,[unread,policy],["owner--member"])),1);
  assert.equal(Number(await redis(["HEXISTS",unread,"owner--member"])),0);
});


test("Redis serializes attachment persistence against late callbacks and orphan deletion claims",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const send=lua("src/app/api/message/send/route.ts","atomicPersistMessage");
  const register=lua("src/app/api/upload/route.ts","atomicRegisterOrphan");
  const claim=lua("src/app/api/maintenance/media-cleanup/route.ts","atomicClaimOrphan");
  const finish=lua("src/app/api/maintenance/media-cleanup/route.ts","atomicFinishOrphan");
  const url="https://bucket.public.blob.vercel-storage.com/fixture.png";
  const state="media:state:fixture",orphans="media:orphans";
  const keys=["id","fingerprint",CHAT,"chat:expiring","outbox",orphans,"unread",state,"policy"];
  const marker="media:index:fixture";
  await redis(["SET",marker,"verified-v1"]);
  const msg=seedMessage("m1",{mediaUrl:url});
  const args=["1000",msg,"","","owner--member","fp",JSON.stringify({payload:msg}),url,"1"];
  assert.equal(Number(await evalLua(register,[orphans,state],[url,"1000"])),1);
  assert.equal(Number(await evalLua(register,[orphans,state],[url,"2000"])),1);
  assert.equal(Number(await redis(["ZSCORE",orphans,url])),1000);
  assert.equal((await evalLua(send,keys,args)).split("\n")[0],"1");
  assert.equal(Number(await evalLua(register,[orphans,state],[url,"3000"])),0);
  assert.equal(Number(await redis(["ZCARD",orphans])),0);
  assert.equal(Number(await evalLua(claim,[orphans,state,marker],[url,"4000"])),0);
  await redis(["FLUSHDB"]);
  await redis(["SET",marker,"verified-v1"]);
  await evalLua(register,[orphans,state],[url,"1000"]);
  assert.equal(Number(await evalLua(claim,[orphans,state,marker],[url,"2000"])),1);
  assert.equal((await evalLua(send,keys,args)).split("\n")[0],"-3");
  assert.equal(Number(await redis(["ZCARD",CHAT])),0);
  assert.equal(Number(await evalLua(finish,[orphans,state],[url])),1);
  assert.equal(Number(await evalLua(register,[orphans,state],[url,"3000"])),0);
  assert.equal((await evalLua(send,keys,args)).split("\n")[0],"-3");
});


test("Redis expiry atomically checks reservation and exact row before queueing media",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/app/api/cron/cleanup-expired-messages/route.ts","atomicExpireLegacy");
  const keys=[CHAT,"chat:expiring","policy:fixture","media:cleanup"];
  const message=seedMessage("expired",{expiresAt:1200});
  const index=JSON.stringify({chatKey:CHAT,messageId:"expired",raw:message});
  const job=JSON.stringify({url:"https://bucket.public.blob.vercel-storage.com/a.png",chatKey:CHAT,queuedAt:2000});
  const call=(mode,raw=message)=>evalLua(script,keys,[index,"2000","5000",mode,raw,"expired",job]);
  await redis(["ZADD",CHAT,"1000",message]);
  await redis(["ZADD",keys[1],"1200",index]);
  assert.equal(Number(await call("probe")),1);
  await redis(["SET",keys[2],"reserved"]);
  assert.equal(Number(await call("expire")),-1);
  assert.equal(Number(await redis(["ZSCORE",keys[1],index])),5000);
  assert.equal((await rows(CHAT)).length,1);
  assert.equal((await rows(keys[3])).length,0);
  await redis(["DEL",keys[2]]);
  await redis(["ZADD",keys[1],"1200",index]);
  assert.equal(Number(await call("expire",seedMessage("wrong",{expiresAt:1200}))),-2);
  assert.equal((await rows(keys[3])).length,0);
  await redis(["ZADD",keys[1],"1200",index]);
  assert.equal(Number(await call("expire")),1);
  assert.equal(Number(await call("expire")),0);
  assert.equal((await rows(CHAT)).length,0);
  assert.equal((await rows(keys[1])).length,0);
  assert.deepEqual(await rows(keys[3]),[JSON.parse(job)]);
});


test("Redis shared attachment references serialize with cleanup claims",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const send=lua("src/app/api/message/send/route.ts","atomicPersistMessage");
  const remove=lua("src/app/api/message/delete/route.ts","atomicDelete");
  const claim=lua("src/lib/legacy-media-cleanup.ts","atomicClaimLegacyCleanup");
  const finish=lua("src/lib/legacy-media-cleanup.ts","atomicFinishLegacyCleanup");
  const state="media:state:fixture",policy="policy:fixture",queue="media:cleanup",url="https://bucket.public.blob.vercel-storage.com/shared.png";
  const persist=(id,chat)=>evalLua(send,["id:"+id,"fp:"+id,chat,"expiry","outbox","orphans","unread",state,policy],["1000",seedMessage(id,{mediaUrl:url}),"","","owner--member","fp","{}",url,"1"]);
  const a=CHAT,b="chat:other:messages";
  assert.equal((await persist("a",a)).split("\n")[0],"1");
  assert.equal((await persist("b",b)).split("\n")[0],"1");
  assert.equal(Number(await redis(["SCARD",state+":refs"])),2);
  const erase=(id,chat)=>evalLua(remove,[chat,queue,policy,state],[id,"owner","2000","false",url]);
  const first=JSON.parse(await erase("a",a)).cleanupRecord;
  const marker="media:index:fixture";
  const keys=[queue,state,policy,marker];
  assert.equal(Number(await evalLua(claim,keys,[first,"2000","1","3000"])),-1);
  await redis(["SET",marker,"verified-v1"]);
  await redis(["ZADD",queue,"2000",first]);
  // Explicitly exercise the scoped flag rather than rely on provider IO.
  assert.equal(Number(await evalLua(claim,keys,[first,"2000","1","3000"])),-1);
  assert.equal(Number(await redis(["SCARD",state+":refs"])),1);
  const second=JSON.parse(await erase("b",b)).cleanupRecord;
  assert.equal(Number(await redis(["SCARD",state+":refs"])),0);
  assert.equal(Number(await evalLua(claim,keys,[second,"2000","1","3000"])),1);
  assert.equal((await persist("c",a)).split("\n")[0],"-3");
  assert.equal(Number(await evalLua(finish,keys,[second])),1);
  assert.equal((await persist("d",a)).split("\n")[0],"-3");
  assert.equal(Number(await evalLua(claim,keys,[first,"4000","1","5000"])),0);
});


test("Redis legacy orphan claim fails closed on missing or invalid migration marker",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const claim=lua("src/app/api/maintenance/media-cleanup/route.ts","atomicClaimOrphan");
  const queue="media:orphans",state="media:state:fixture",marker="media:index:fixture";
  const url="https://bucket.public.blob.vercel-storage.com/orphan.png";
  await redis(["ZADD",queue,"1000",url]);
  const attempt=()=>evalLua(claim,[queue,state,marker],[url,"2000"]);
  assert.equal(Number(await attempt()),-1);
  assert.equal(Number(await redis(["EXISTS",state])),0);
  assert.equal(Number(await redis(["ZSCORE",queue,url])),1000);
  await redis(["SET",marker,"unexpected"]);
  assert.equal(Number(await attempt()),-1);
  assert.equal(Number(await redis(["EXISTS",state])),0);
  assert.equal(Number(await redis(["ZCARD",queue])),1);
  await redis(["SET",marker,"verified-v1"]);
  assert.equal(Number(await attempt()),1);
  assert.equal(await redis(["GET",state]),"deleting");
});


test("Redis attachment ownership and source authorization serialize with persistence",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const send=lua("src/app/api/message/send/route.ts","atomicPersistMessage");
  const register=lua("src/app/api/upload/route.ts","atomicRegisterOrphan");
  const state="media:state:fixture",url="https://bucket.public.blob.vercel-storage.com/owned.png";
  const keys=["id","fp",CHAT,"expiry","outbox","orphans","unread",state,"policy"];
  const message=seedMessage("owned",{mediaUrl:url});
  const args=["1000",message,"","","owner--member","fp","{}",url,"1"];
  const code=async(k,a)=>(await evalLua(send,k,a)).split("\n")[0];
  assert.equal(await code(keys,[...args,"owner","binding-a"]),"-5");
  assert.equal(Number(await evalLua(register,["orphans",state],[url,"1000","binding-a"])),1);
  assert.equal(Number(await evalLua(register,["orphans",state],[url,"1000","binding-b"])),-1);
  assert.equal(await code(keys,[...args,"owner","binding-b"]),"-4");
  assert.equal(await code(keys,[...args,"owner","binding-a"]),"1");
  const source="chat:source:messages",sourcePolicy="source:policy",membership="user:owner:friends";
  const raw=seedMessage("source",{mediaUrl:url});
  const forwardKeys=["forward-id","forward-fp",...keys.slice(2,-2),source,sourcePolicy,membership,"user:member:friends","source:generation","user:owner","user:member",state,"policy"];
  const forwardArgs=[...args.slice(0,1),seedMessage("forward",{mediaUrl:url}),...args.slice(2),"forward",raw,"member","source","","owner","","","commit","direct","a".repeat(64),"owner--member"];
  await redis(["SET","user:owner",'{"id":"owner"}']);
  await redis(["SET","user:member",'{"id":"member"}']);
  await redis(["SET","source:generation","a".repeat(64)]);
  await redis(["ZADD",source,"1000",raw]);
  assert.equal(await code(forwardKeys,forwardArgs),"-4");
  await redis(["SADD",membership,"member"]);
  assert.equal(await code(forwardKeys,forwardArgs),"-4");
  await redis(["SADD","user:member:friends","owner"]);
  await redis(["SET","source:generation","b".repeat(64)]);
  assert.equal(await code(forwardKeys,forwardArgs),"-4");
  await redis(["SET","source:generation","a".repeat(64)]);
  await redis(["SET","user:member",'{"id":"member","suspendedAt":123}']);
  assert.equal(await code(forwardKeys,forwardArgs),"-4");
  await redis(["SET","user:member",'{"id":"member"}']);
  await redis(["SET",sourcePolicy,"reserved"]);
  assert.equal(await code(forwardKeys,forwardArgs),"-4");
  await redis(["DEL",sourcePolicy]);
  await redis(["ZREM",source,raw]);
  assert.equal(await code(forwardKeys,forwardArgs),"-4");
  await redis(["ZADD",source,"1000",raw]);
  assert.equal(await code(forwardKeys,forwardArgs),"1");
  assert.equal(Number(await redis(["SCARD",state+":refs"])),2);
});


test("Redis direct send and replay atomically require reciprocal friendship, current generation and active accounts",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/app/api/message/send/route.ts","atomicPersistMessage");
  const state="media:state:fixture",policy="policy:fixture",url="https://bucket.public.blob.vercel-storage.com/race.png",generation="generation:fixture";
  const keys=["id","fp",CHAT,"expiry","outbox","orphans","unread","friends:owner","friends:member",generation,"user:owner","user:member",state,policy];
  const msg=seedMessage("m1",{mediaUrl:url});
  const args=["1000",msg,"","","owner--member","fp","{}",url,"1","off","","","","direct","owner","member","a".repeat(64),"commit"];
  const code=async(a=args)=>(await evalLua(script,keys,a)).split("\n")[0];
  await redis(["SET","user:owner",'{"id":"owner"}']);
  await redis(["SET","user:member",'{"id":"member"}']);
  await redis(["SET",generation,"a".repeat(64)]);
  await redis(["SADD","friends:owner","member"]);
  assert.equal(await code(),"-7");
  await redis(["SADD","friends:member","owner"]);
  await redis(["SET",generation,"b".repeat(64)]);
  assert.equal(await code(),"-7");
  await redis(["SET",generation,"a".repeat(64)]);
  await redis(["SET","user:member",'{"id":"member","suspendedAt":123}']);
  assert.equal(await code(),"-7");
  assert.equal(await redis(["ZCARD",CHAT]),"0");
  assert.equal(await redis(["ZCARD","outbox"]),"0");
  assert.equal(await redis(["EXISTS","id"]),"0");
  assert.equal(await redis(["SCARD",state+":refs"]),"0");
  await redis(["SET","user:member",'{"id":"member"}']);
  assert.equal(await code([...args.slice(0,-1),"probe"]),"-8");
  assert.equal(await code(),"1");
  assert.equal(await code([...args.slice(0,-1),"probe"]),"0");
  await redis(["SREM","friends:member","owner"]);
  assert.equal(await code([...args.slice(0,-1),"probe"]),"-7");
  await redis(["SADD","friends:member","owner"]);
  await redis(["SET",generation,"b".repeat(64)]);
  assert.equal(await code(),"-7");
  assert.equal(await redis(["ZCARD",CHAT]),"1");
  assert.equal(await redis(["HGET","unread","owner--member"]),"1");
  assert.equal(await redis(["SCARD",state+":refs"]),"1");
});


test("Redis direct edit/delete/react/read authorize before any message or unread side effect",{skip:!enabled},async()=>{
  const scripts=[
    [lua("src/app/api/message/edit/route.ts","atomicEdit"),[CHAT,"policy"],["m1","owner","changed"],false],
    [lua("src/app/api/message/delete/route.ts","atomicDelete"),[CHAT,"media:cleanup","policy","media:state:fixture"],["m1","owner","2000","false","https://bucket.public.blob.vercel-storage.com/a.png",CHAT],false],
    [lua("src/app/api/message/react/route.ts","atomicReact"),[CHAT,"policy"],["m1","👍","owner"],false],
    [lua("src/app/api/message/read/route.ts","atomicLegacyRead"),["unread","policy"],["owner--member"],true]
  ];
  for(const [script,baseKeys,baseArgs,isRead] of scripts){
    await redis(["FLUSHDB"]);
    const raw=seedMessage("m1",{mediaUrl:"https://bucket.public.blob.vercel-storage.com/a.png"});
    const generation="a".repeat(64),state="media:state:fixture";
    const keys=[...baseKeys,"friends:owner","friends:member","generation","user:owner","user:member"];
    const args=[...baseArgs,"owner","member",generation];
    const call=async()=>{const result=await evalLua(script,keys,args);return isRead?Number(result):JSON.parse(result);};
    const rejected=async()=>{const result=await call();assert.deepEqual(result,isRead?-1:{error:"Forbidden"});};
    await redis(["ZADD",CHAT,"1000",raw]);
    await redis(["HSET","unread","owner--member","2"]);
    await redis(["SADD",state+":refs",CHAT+"|m1"]);
    await redis(["SET","user:owner",'{"id":"owner"}']);
    await redis(["SET","user:member",'{"id":"member"}']);
    await redis(["SET","generation",generation]);
    await redis(["SADD","friends:owner","member"]);
    await rejected();
    await redis(["SADD","friends:member","owner"]);
    await redis(["SET","generation","b".repeat(64)]);
    await rejected();
    await redis(["SET","generation",generation]);
    await redis(["SET","user:member",'{"id":"member","suspendedAt":123}']);
    await rejected();
    await redis(["SET","user:member",'{"id":"wrong"}']);
    await rejected();
    assert.equal(await redis(["ZRANGE",CHAT,"0","-1"]),raw);
    assert.equal(await redis(["HGET","unread","owner--member"]),"2");
    assert.equal(await redis(["ZCARD","media:cleanup"]),"0");
    assert.equal(await redis(["SISMEMBER",state+":refs",CHAT+"|m1"]),"1");
    await redis(["SET","user:member",'{"id":"member"}']);
    const allowed=await call();
    if(isRead){assert.equal(allowed,1);assert.equal(await redis(["HEXISTS","unread","owner--member"]),"0");}
    else {assert.ok(allowed.message);assert.equal(allowed.error,undefined);assert.equal(await redis(["ZCARD",CHAT]),"1");}
  }
});


test("Redis forwarding with direct destination validates group source before writing and excludes authorization keys from unread counters",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const send=lua("src/app/api/message/send/route.ts","atomicPersistMessage");
  const url="https://bucket.public.blob.vercel-storage.com/group-source.png";
  const source="chat:group--g1:messages",group="group:g1",membership="group:g1:members",state="media:state:fixture";
  const raw=seedMessage("source",{receiverId:"group--g1",mediaUrl:url});
  const keys=["id","fp",CHAT,"expiry","outbox","orphans","unread","friends:owner","friends:member","destination:generation","user:owner","user:member",source,"source:policy",membership,group,"user:owner",state,"policy"];
  const args=["1000",seedMessage("forward",{mediaUrl:url}),"","","owner--member","fp","{}",url,"1","forward",raw,"owner","source","direct","owner","member","","commit","group","0","group--g1"];
  const call=async()=>(await evalLua(send,keys,args)).split("\n")[0];
  await redis(["SET","user:owner",'{"id":"owner"}']);await redis(["SET","user:member",'{"id":"member"}']);
  await redis(["SADD","friends:owner","member"]);await redis(["SADD","friends:member","owner"]);
  await redis(["SADD",membership,"owner"]);await redis(["ZADD",source,"1000",raw]);
  assert.equal(await call(),"-4");
  await redis(["SET",group,'{"id":"g1"}']);await redis(["SREM",membership,"owner"]);
  assert.equal(await call(),"-4");
  await redis(["SADD",membership,"owner"]);await redis(["SET","source:policy","reserved"]);
  assert.equal(await call(),"-4");
  assert.equal(await redis(["ZCARD",CHAT]),"0");assert.equal(await redis(["EXISTS","id"]),"0");
  await redis(["DEL","source:policy"]);
  // Rejoining with the same roster must not authorize the old source snapshot.
  await redis(["SET",group,'{"id":"g1","membershipGeneration":2}']);
  assert.equal(await call(),"-4");
  assert.equal(await redis(["ZCARD",CHAT]),"0");
  assert.equal(await redis(["EXISTS","id"]),"0");
  const freshArgs=[...args];freshArgs[19]="2";
  assert.equal((await evalLua(send,keys,freshArgs)).split("\n")[0],"1");
  assert.equal(await redis(["HGET","unread","owner--member"]),"1");
  assert.equal(await redis(["SCARD",state+":refs"]),"1");
  assert.equal(await redis(["SISMEMBER",membership,"owner"]),"1");
});


test("Redis group edit/delete/react/read require current membership or verified moderator identity and active account",{skip:!enabled},async()=>{
  const chat="chat:group--g1:messages",state="media:state:fixture",url="https://bucket.public.blob.vercel-storage.com/a.png";
  const scripts=[
    [lua("src/app/api/message/edit/route.ts","atomicEdit"),[chat,"policy"],["m1","owner","changed"],false],
    [lua("src/app/api/message/delete/route.ts","atomicDelete"),[chat,"media:cleanup","policy",state],["m1","owner","2000","false",url,chat],false],
    [lua("src/app/api/message/react/route.ts","atomicReact"),[chat,"policy"],["m1","👍","owner"],false],
    [lua("src/app/api/message/read/route.ts","atomicLegacyRead"),["unread","policy"],["group--g1"],true]
  ];
  for(const [script,baseKeys,baseArgs,isRead] of scripts){
    await redis(["FLUSHDB"]);
    const raw=seedMessage("m1",{receiverId:"group--g1",mediaUrl:url});
    const keys=[...baseKeys,"group:g1","group:g1:members","user:owner"];
    const call=async(mode="member",email="")=>{
      const result=await evalLua(script,keys,[...baseArgs,"owner","g1",mode,email,"0"]);
      return isRead?Number(result):JSON.parse(result);
    };
    const rejected=async(mode,email)=>assert.deepEqual(await call(mode,email),isRead?-1:{error:"Forbidden"});
    await redis(["ZADD",chat,"1000",raw]);await redis(["HSET","unread","group--g1","2"]);
    await redis(["SADD",state+":refs",chat+"|m1"]);
    await redis(["SET","user:owner",'{"id":"owner","email":"owner@example.test"}']);
    await redis(["SADD","group:g1:members","owner"]);
    await rejected();
    await redis(["SET","group:g1",'{"id":"g1"}']);
    await redis(["SREM","group:g1:members","owner"]);
    await rejected();
    await rejected("moderator","other@example.test");
    await redis(["SADD","group:g1:members","owner"]);
    await redis(["SET","user:owner",'{"id":"owner","email":"owner@example.test","suspendedAt":123}']);
    await rejected();await rejected("moderator","owner@example.test");
    assert.equal(await redis(["ZRANGE",chat,"0","-1"]),raw);
    assert.equal(await redis(["HGET","unread","group--g1"]),"2");
    assert.equal(await redis(["ZCARD","media:cleanup"]),"0");
    assert.equal(await redis(["SISMEMBER",state+":refs",chat+"|m1"]),"1");
    await redis(["SET","user:owner",'{"id":"owner","email":"owner@example.test"}']);
    const result=await call();
    if(isRead)assert.equal(result,1);else assert.ok(result.message);
  }
});


test("Redis group sends and retry probes validate exact roster, settings and actor before persistence",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/app/api/message/send/route.ts","atomicPersistMessage");
  const group="group:g1",members=group+":members",actor="user:owner",state="media:state:fixture";
  const raw=JSON.stringify({id:"g1",creatorId:"owner",adminIds:["owner"],settings:{}});
  const chat="chat:group--g1:messages";
  const keys=["id","fp",chat,"expiry","outbox","orphans","unread:member",group,members,actor,state,"policy"];
  const args=["1000",seedMessage("m1",{receiverId:"group--g1"}),"","","group--g1","fp","{}","","0","off","","","","member","owner","","","commit","","","",raw,'["member","owner"]',""];
  const call=async(k=keys,a=args)=>(await evalLua(script,k,a)).split("\n")[0];
  await redis(["SET",group,raw]);await redis(["SET",actor,'{"id":"owner"}']);
  await redis(["SADD",members,"owner","other"]);
  assert.equal(await call(),"-6");
  await redis(["SREM",members,"other"]);await redis(["SADD",members,"member"]);
  await redis(["SET",group,JSON.stringify({id:"g1",settings:{onlyAdminsCanSendMessages:true}})]);
  assert.equal(await call(),"-6");
  await redis(["SET",group,raw]);await redis(["SET",actor,'{"id":"owner","suspendedAt":123}']);
  assert.equal(await call(),"-6");
  assert.equal(await redis(["ZCARD",chat]),"0");assert.equal(await redis(["EXISTS","id"]),"0");
  assert.equal(await redis(["ZCARD","outbox"]),"0");
  await redis(["SET",actor,'{"id":"owner"}']);
  assert.equal(await call(),"1");
  const probeKeys=keys.filter(key=>key!=="unread:member");
  const probe=[...args];probe[17]="probe";
  assert.equal(await call(probeKeys,probe),"0");
  await redis(["SREM",members,"member"]);await redis(["SADD",members,"other"]);
  assert.equal(await call(probeKeys,probe),"-6");
  assert.equal(await redis(["ZCARD",chat]),"1");
  assert.equal(await redis(["HGET","unread:member","group--g1"]),"1");
});


test("Redis group mutation rejects a changed epoch with identical member set and permits current generation",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/app/api/message/edit/route.ts","atomicEdit");
  const chat="chat:group--g1:messages",raw=seedMessage("m1",{receiverId:"group--g1"});
  const keys=[chat,"policy","group:g1","group:g1:members","user:owner"];
  const args=["m1","owner","changed","owner","g1","member","","1"];
  await redis(["SET","group:g1",'{"id":"g1","membershipGeneration":3}']);
  await redis(["SET","user:owner",'{"id":"owner"}']);
  await redis(["SADD","group:g1:members","owner","member"]);
  await redis(["ZADD",chat,"1000",raw]);
  assert.deepEqual(JSON.parse(await evalLua(script,keys,args)),{error:"Forbidden"});
  assert.equal(await redis(["ZRANGE",chat,"0","-1"]),raw);
  const current=[...args.slice(0,-1),"3"];
  assert.equal(JSON.parse(await evalLua(script,keys,current)).message.text,"changed");
});
