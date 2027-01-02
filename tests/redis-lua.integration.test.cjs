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

test("Redis Lua integration: group mutation checks CAS and atomically updates member indexes", { skip: !enabled }, async () => {
  const script = lua("src/app/api/group/[groupId]/manage/route.ts", "atomicGroupMutation");
  await redis(["FLUSHDB"]);

  const groupKey = "group:g1";
  const memberSet = "group:g1:members";
  const actorGroups = "user:owner:groups";
  const messages = "chat:group--g1:messages";
  const features = "group:g1:features";
  const removedUserGroups = "user:member:groups";
  const before = JSON.stringify({ id: "g1", memberIds: ["owner", "member"], adminIds: ["owner"] });
  const after = JSON.stringify({ id: "g1", memberIds: ["owner"], adminIds: ["owner"] });
  const event = JSON.stringify({ id: "removed", timestamp: 1234, senderId: "system", text: "Removed" });

  await redis(["SET", groupKey, before]);
  await redis(["SADD", memberSet, "owner", "member"]);
  await redis(["SADD", actorGroups, "g1"]);
  await redis(["SADD", removedUserGroups, "g1"]);
  await redis(["SET", features, "{}"]);

  const stale = await evalLua(script, [groupKey, memberSet, actorGroups, messages, features, removedUserGroups,"groups","policy:group","archive:group","retired:groups","outbox:group","retired:identity"],
    [JSON.stringify({ old: true }), "remove", after, "owner", "g1", '["member"]', event, "false"]);
  assert.equal(stale, "0", "stale writers must not commit");

  const committed = await evalLua(script, [groupKey, memberSet, actorGroups, messages, features, removedUserGroups,"groups","policy:group","archive:group","retired:groups","outbox:group","retired:identity"],
    [before, "remove", after, "owner", "g1", '["member"]', event, "false"]);
  assert.equal(committed, "1");
  assert.equal(await redis(["GET", groupKey]), after);
  assert.equal(await redis(["SISMEMBER", memberSet, "member"]), "0");
  assert.equal(await redis(["SISMEMBER", removedUserGroups, "g1"]), "0");
  assert.notEqual(await redis(["ZSCORE", messages, event]), "");
});

test("Redis Lua integration: final-member deletion removes group, feature, message and user indexes", { skip: !enabled }, async () => {
  const script = lua("src/app/api/group/[groupId]/manage/route.ts", "atomicGroupMutation");
  await redis(["FLUSHDB"]);
  const groupKey = "group:g-empty";
  const members = "group:g-empty:members";
  const userGroups = "user:owner:groups";
  const messages = "chat:group--g-empty:messages";
  const features = "group:g-empty:features";
  const globalGroups = "groups";

  await redis(["SET", groupKey, '{"id":"g-empty","memberIds":["owner"]}']);
  await redis(["SADD", members, "owner"]);
  await redis(["SADD", userGroups, "g-empty"]);
  await redis(["SADD", globalGroups, "g-empty"]);
  await redis(["SET", features, '{"polls":[]}']);
  await redis(["ZADD", messages, "1", '{"id":"m1"}']);

  const result = await evalLua(script, [groupKey, members, userGroups, messages, features, globalGroups,"policy:group","archive:group","retired:groups","outbox:group","retired:identity"],
    ['{"id":"g-empty","memberIds":["owner"]}', "leave", "", "owner", "g-empty", '["owner"]', "", "true","","","false","2000"]);
  assert.equal(result, "1");
  assert.equal(await redis(["EXISTS", groupKey]), "0");
  assert.equal(await redis(["EXISTS", members]), "0");
  assert.equal(await redis(["EXISTS", features]), "0");
  assert.equal(await redis(["EXISTS", messages]), "0");
  assert.equal(await redis(["ZCARD","archive:group"]),"1");
  assert.equal(await redis(["ZSCORE","retired:groups","g-empty"]),"2000");
  assert.equal(await redis(["GET","retired:identity"]),"retired-v1");
  assert.equal(await redis(["TTL","retired:identity"]),"-1");
  assert.equal(await redis(["SISMEMBER", userGroups, "g-empty"]), "0");
  assert.equal(await redis(["SISMEMBER", globalGroups, "g-empty"]), "0", "global SuperAdmin group index is cleaned up atomically");
});

test("Redis Lua integration: poll voting atomically replaces a prior choice and rejects invalid options", { skip: !enabled }, async () => {
  const script = lua("src/app/api/group/[groupId]/features/route.ts", "atomicFeatureUpdate");
  await redis(["FLUSHDB"]);
  const groupRaw=JSON.stringify({id:"g1",memberIds:["owner","member"]});
  await redis(["SET","group:g1",groupRaw]);
  const key = "group:g1:features";
  const initial = {
    polls: [{ id: "p1", closed: false, multiple: false, options: [
      { id: "a", votes: ["member"] }, { id: "b", votes: [] }
    ] }],
    events: [],
    announcements: []
  };
  await redis(["SET", key, JSON.stringify(initial)]);

  const vote = await evalLua(script, [key,"chat:group--g1:messages","chat:expiring","policy:g1","group:g1"], ["member", "votePoll", '{"pollId":"p1","optionIds":["b","b"]}',"",groupRaw,"chat:group--g1:messages"]);
  const parsed = JSON.parse(vote);
  assert.deepEqual(parsed.result.options.map(option => option.votes), [[], ["member"]]);
  const storedAfterVote = JSON.parse(await redis(["GET", key]));
  assert.deepEqual(storedAfterVote.polls[0].options.map(option => option.votes), [[], ["member"]]);
  assert.deepEqual(storedAfterVote.events, []);
  assert.deepEqual(storedAfterVote.announcements, []);

  const unchanged = await redis(["GET", key]);
  const invalid = JSON.parse(await evalLua(script, [key,"chat:group--g1:messages","chat:expiring","policy:g1","group:g1"], ["outsider", "votePoll", '{"pollId":"p1","optionIds":["not-an-option"]}',"",groupRaw,"chat:group--g1:messages"]));
  assert.equal(invalid.error, "Invalid poll selection");
  assert.equal(await redis(["GET", key]), unchanged, "invalid vote must not mutate stored feature data");
});

test("Redis Lua integration: event time-slot voting is atomic, member-isolated, deduplicated and fail-closed", { skip: !enabled }, async () => {
  const script = lua("src/app/api/group/[groupId]/features/route.ts", "atomicFeatureUpdate");
  await redis(["FLUSHDB"]);
  const groupRaw=JSON.stringify({id:"g1",memberIds:["owner","member"]});
  await redis(["SET","group:g1",groupRaw]);
  const key = "group:g1:features";
  await redis(["SET", key, JSON.stringify({
    polls: [],
    events: [{ id: "event-1", timeOptions: [
      { id: "slot-a", startsAt: 1000, votes: [] },
      { id: "slot-b", startsAt: 2000, votes: [] },
      { id: "slot-c", startsAt: 3000, votes: [] }
    ], responses: { going: [], maybe: [], "not-going": [] } }],
    announcements: []
  })]);

  const vote = (userId, optionIds) => evalLua(script, [key,"chat:group--g1:messages","chat:expiring","policy:g1","group:g1"], [
    userId, "voteEvent", JSON.stringify({ eventId: "event-1", optionIds }),"",groupRaw,"chat:group--g1:messages"
  ]);

  const [memberA, memberB] = await Promise.all([
    vote("member-a", ["slot-a", "slot-a", "slot-b"]),
    vote("member-b", ["slot-c"])
  ]);
  assert.equal(JSON.parse(memberA).error, undefined);
  assert.equal(JSON.parse(memberB).error, undefined);

  let stored = JSON.parse(await redis(["GET", key]));
  assert.deepEqual(stored.events[0].timeOptions.map(option => option.votes), [
    ["member-a"], ["member-a"], ["member-b"]
  ], "concurrent votes from different users must not overwrite one another");

  await vote("member-a", ["slot-b"]);
  stored = JSON.parse(await redis(["GET", key]));
  assert.deepEqual(stored.events[0].timeOptions.map(option => option.votes), [
    [], ["member-a"], ["member-b"]
  ], "a member's replacement vote must remove all of their prior selections only");

  const beforeInvalid = await redis(["GET", key]);
  const invalid = JSON.parse(await vote("attacker", ["not-a-real-slot"]));
  assert.equal(invalid.error, "Invalid event time selection");
  assert.equal(await redis(["GET", key]), beforeInvalid, "invalid votes must not mutate persisted event data");

  const missing = JSON.parse(await evalLua(script, [key,"chat:group--g1:messages","chat:expiring","policy:g1","group:g1"], [
    "member-a", "voteEvent", JSON.stringify({ eventId: "missing", optionIds: ["slot-a"] }),"",groupRaw,"chat:group--g1:messages"
  ]));
  assert.equal(missing.error, "Event not found");
  assert.equal(await redis(["GET", key]), beforeInvalid, "unknown events must not mutate persisted data");
});

test("Redis Lua integration: creating a group feature atomically writes its inbox message and expiry index", { skip: !enabled }, async () => {
  const script = lua("src/app/api/group/[groupId]/features/route.ts", "atomicFeatureUpdate");
  await redis(["FLUSHDB"]);
  const groupRaw=JSON.stringify({id:"g1",memberIds:["owner","member"]});
  await redis(["SET","group:g1",groupRaw]);
  const featureKey = "group:g1:features";
  const messageKey = "chat:group--g1:messages";
  const expiryKey = "chat:expiring";
  const payload = JSON.stringify({
    id: "poll-1",
    question: "Which roadmap?",
    options: [{ id: "a", label: "A", votes: [] }, { id: "b", label: "B", votes: [] }],
    multiple: false,
    createdBy: "owner",
    createdAt: 100,
    closed: false
  });
  const message = JSON.stringify({
    id: "message-1",
    receiverId: "group--g1",
    senderId: "owner",
    text: "Poll: Which roadmap?",
    timestamp: 100,
    expiresAt: 500,
    featureType: "poll",
    featureId: "poll-1"
  });

  const result = JSON.parse(await evalLua(script, [featureKey, messageKey, expiryKey,"policy:g1","group:g1"], ["owner", "createPoll", payload, message,groupRaw,messageKey]));
  assert.equal(result.result.id, "poll-1");
  assert.equal(await redis(["ZRANGE", messageKey, "0", "-1"]), message, "inbox message is committed with the feature");
  const expiryRows = JSON.parse(await redis(["ZRANGE", expiryKey, "0", "-1"]));
  assert.equal(expiryRows.chatKey, messageKey);
  assert.equal(expiryRows.messageId, "message-1");
  assert.equal(expiryRows.raw, message);
});

test("Redis Lua integration: pinning rejects system/deleted messages and updates valid sorted-set entries", { skip: !enabled }, async () => {
  const script = lua("src/app/api/group/[groupId]/pin/route.ts", "atomicPinUpdate");
  await redis(["FLUSHDB"]);
  const groupRaw=JSON.stringify({id:"g1",memberIds:["owner","member"]});
  await redis(["SET","group:g1",groupRaw]);
  const key = "chat:group--g1:messages";
  const normal = JSON.stringify({ id: "m1", senderId: "member", timestamp: 42, text: "hello" });
  const system = JSON.stringify({ id: "sys", senderId: "system", timestamp: 43, text: "join" });
  const deleted = JSON.stringify({ id: "gone", senderId: "member", timestamp: 44, isDeleted: true, text: "gone" });
  await redis(["ZADD", key, "42", normal, "43", system, "44", deleted]);

  const pinned = JSON.parse(await evalLua(script, [key,"policy:g1","group:g1"], ["m1", "true", "100", "owner",groupRaw]));
  assert.equal(pinned.isPinned, true);
  assert.equal(pinned.pinnedAt, 100);
  assert.equal(pinned.pinnedBy, "owner");

  const systemResult = JSON.parse(await evalLua(script, [key,"policy:g1","group:g1"], ["sys", "true", "101", "owner",groupRaw]));
  const deletedResult = JSON.parse(await evalLua(script, [key,"policy:g1","group:g1"], ["gone", "true", "102", "owner",groupRaw]));
  assert.equal(systemResult.error, "Message cannot be pinned");
  assert.equal(deletedResult.error, "Message cannot be pinned");

  const unpinned = JSON.parse(await evalLua(script, [key,"policy:g1","group:g1"], ["m1", "false", "103", "owner",groupRaw]));
  assert.equal(unpinned.isPinned, false);
  assert.equal(unpinned.pinnedAt, undefined);
});

test("Redis Lua integration: member add compare-and-sets both the group and the community documents", { skip: !enabled }, async () => {
  const script = lua("src/lib/group-atomic-commit.ts", "atomicGroupMemberAdd");
  await redis(["FLUSHDB"]);

  const groupKey = "group:g-add";
  const members = "group:g-add:members";
  const messages = "chat:group--g-add:messages";
  const communityKey = "community:c-add";
  const before = JSON.stringify({ id: "g-add", memberIds: ["owner"], creatorId: "owner" });
  const after = JSON.stringify({ id: "g-add", memberIds: ["owner", "new-member"], creatorId: "owner" });
  const systemMessage = JSON.stringify({ id: "m-add", senderId: "system", timestamp: 42, text: "Added new-member" });
  const communityBefore = JSON.stringify({ id: "c-add", memberIds: ["owner"] });
  const communityAfter = JSON.stringify({ id: "c-add", memberIds: ["owner", "new-member"] });

  await redis(["SET", groupKey, before]);
  await redis(["SET", communityKey, communityBefore]);
  await redis(["SADD", "user:owner:groups", "g-add"]);

  // A stale group document returns 0 and must not commit anything.
  const staleGroup = await evalLua(script, [groupKey, members, messages,"policy:g-add",communityKey,"user:new-member:groups","user:new-member:communities"],
    [JSON.stringify({ stale: true }), "addMembers", after, "owner", "g-add", '["new-member"]',
      systemMessage, "false", communityKey, communityAfter, "c-add", communityBefore]);
  assert.equal(staleGroup, "0");
  assert.equal(await redis(["GET", groupKey]), before, "a stale group must not commit");

  // A stale community document returns 2 and must not commit the group either.
  const staleCommunity = await evalLua(script, [groupKey, members, messages,"policy:g-add",communityKey,"user:new-member:groups","user:new-member:communities"],
    [before, "addMembers", after, "owner", "g-add", '["new-member"]',
      systemMessage, "false", communityKey, communityAfter, "c-add", JSON.stringify({ id: "c-add", memberIds: ["stale"] })]);
  assert.equal(staleCommunity, "2");
  assert.equal(await redis(["GET", groupKey]), before, "a stale community must not commit the group either");
  assert.equal(await redis(["GET", communityKey]), communityBefore, "a stale community must not commit itself");
  assert.equal(await redis(["SISMEMBER", members, "new-member"]), "0");

  // Fresh documents return 1 and commit every write atomically.
  const committed = await evalLua(script, [groupKey, members, messages,"policy:g-add",communityKey,"user:new-member:groups","user:new-member:communities"],
    [before, "addMembers", after, "owner", "g-add", '["new-member"]',
      systemMessage, "false", communityKey, communityAfter, "c-add", communityBefore]);
  assert.equal(committed, "1");
  assert.equal(await redis(["GET", groupKey]), after);
  assert.equal(await redis(["SISMEMBER", members, "new-member"]), "1");
  assert.equal(await redis(["SISMEMBER", "user:new-member:groups", "g-add"]), "1");
  assert.equal(await redis(["SISMEMBER", "user:new-member:communities", "c-add"]), "1");
  assert.notEqual(await redis(["ZSCORE", messages, systemMessage]), "");
  assert.equal(await redis(["GET", communityKey]), communityAfter);
});


test("Redis Lua integration: community broadcast checks linkage, deduplicates and persists all deliveries", { skip: !enabled }, async () => {
  const script = lua("src/app/api/community/[communityId]/announcements/route.ts", "appendAnnouncement");
  await redis(["FLUSHDB"]);
  const key = "community:c1", dedupe = "community:c1:broadcast:owner:req1";
  const before = JSON.stringify({ id: "c1", groupIds: ["g1", "g2"], announcements: [] });
  const announcement = JSON.stringify({ id: "a1", text: "Release" });
  const after = JSON.stringify({ id: "c1", groupIds: ["g1", "g2"], announcements: [JSON.parse(announcement)] });
  const keys = [key, dedupe];
  const deliveries = ["g1", "g2"].map(id => {
    keys.push("group:"+id, "chat:group--"+id+":messages", "chat:group--"+id+":delivery:outbox");
    const message = JSON.stringify({ id: "a1-"+id, text: "Release", timestamp: 100 });
    return { chatId: "group--"+id, unreadKeys: [9], notificationKeys: [10], notification: message, expected: JSON.stringify({ id, communityId: "c1" }), timestamp: 100, message, outbox: JSON.stringify({event:"incoming-message",payload:JSON.parse(message)}) };
  });
  keys.push("user:member:unread", "user:member:community-notifications","policy:g1","policy:g2");
  await redis(["SET", key, before]);
  await redis(["SET", keys[2], deliveries[0].expected]);
  await redis(["SET", keys[5], JSON.stringify({id:"g2",communityId:"other"})]);
  const args = [before, after, JSON.stringify(deliveries), announcement];
  assert.equal(await evalLua(script, keys, args), "0");
  assert.equal(await redis(["GET", key]), before);
  assert.equal(await redis(["ZCARD", keys[3]]), "0");
  await redis(["SET", keys[5], deliveries[1].expected]);
  await redis(["SET","policy:g2","reserved"]);
  assert.equal(await evalLua(script,keys,args),"-2");
  assert.equal(await redis(["GET",key]),before);
  assert.equal(await redis(["ZCARD",keys[3]]),"0");
  assert.equal(await redis(["EXISTS",dedupe]),"0");
  await redis(["DEL","policy:g2"]);
  await redis(["SET", keys[6], "wrong-type"]);
  assert.equal(await evalLua(script, keys, args), "-1");
  assert.equal(await redis(["GET", key]), before);
  assert.equal(await redis(["ZCARD", keys[3]]), "0");
  await redis(["DEL", keys[6]]);
  await redis(["HSET", keys[8], "group--g2", "invalid"]);
  assert.equal(await evalLua(script, keys, args), "-1");
  assert.equal(await redis(["GET", key]), before);
  assert.equal(await redis(["ZCARD", keys[3]]), "0");
  await redis(["HSET", keys[8], "group--g2", "01"]);
  assert.equal(await evalLua(script, keys, args), "-1");
  assert.equal(await redis(["GET", key]), before);
  assert.equal(await redis(["ZCARD", keys[3]]), "0");
  await redis(["DEL", keys[8]]);
  await redis(["SET", keys[9], "wrong-type"]);
  assert.equal(await evalLua(script, keys, args), "-1");
  assert.equal(await redis(["GET", key]), before);
  assert.equal(await redis(["ZCARD", keys[3]]), "0");
  await redis(["DEL", keys[9]]);
  await redis(["ZADD", keys[9], String(100 - 31*86400000), "stale-alert"]);
  assert.equal(await evalLua(script, keys, args), "1");
  assert.equal(await redis(["ZSCORE", keys[9], "stale-alert"]), "");
  const ttl = Number(await redis(["TTL", keys[9]]));
  assert.ok(ttl > 2591900 && ttl <= 2592000);
  assert.equal(await redis(["GET", key]), after);
  assert.equal(await redis(["GET", dedupe]), announcement);
  for (const index of [3,4,6,7]) assert.equal(await redis(["ZCARD", keys[index]]), "1");
  assert.equal(await evalLua(script, keys, args), "0");
  assert.equal(await evalLua(script, keys, [after, after, args[2], announcement]), "2");
  assert.equal(await redis(["ZCARD", keys[9]]), "2");
  assert.equal(await redis(["ZREM", keys[9], deliveries[0].notification]), "1");
  assert.equal(await redis(["ZCARD", keys[9]]), "1");
  for (const id of ["g1","g2"]) assert.equal(await redis(["HGET", keys[8], "group--"+id]), "1");
  for (const index of [3,4,6,7]) assert.equal(await redis(["ZCARD", keys[index]]), "1");
});

test("Redis Lua integration: maximum community broadcast preserves 5100 recipient-group deliveries", { skip: !enabled }, async () => {
  const script = lua("src/app/api/community/[communityId]/announcements/route.ts", "appendAnnouncement");
  await redis(["FLUSHDB"]);
  const ids = Array.from({length:20}, (_,i) => "g"+i);
  const members = Array.from({length:2000}, (_,i) => "u"+i);
  const key = "community:large", dedupe = key+":broadcast:owner:req1";
  const before = JSON.stringify({id:"large", groupIds:ids, memberIds:members, announcements:[]});
  const announcement = JSON.stringify({id:"broadcast1", text:"Release"});
  const after = JSON.stringify({...JSON.parse(before), announcements:[JSON.parse(announcement)]});
  const keys = [key,dedupe];
  const deliveries = ids.map((id,i) => {
    const groupMembers = Array.from({length:255}, (_,j) => members[(i*255+j)%2000]);
    keys.push("group:"+id,"chat:group--"+id+":messages","chat:group--"+id+":delivery:outbox");
    const expected = JSON.stringify({id,communityId:"large",memberIds:groupMembers});
    const message = JSON.stringify({id:"broadcast1-"+id,text:"Release",timestamp:100});
    return {expected,chatId:"group--"+id,timestamp:100,message,outbox:message,notification:message,unreadKeys:[],notificationKeys:[],groupMembers};
  });
  const indexes = new Map();
  for (const delivery of deliveries) for (const id of delivery.groupMembers) {
    if (!indexes.has(id)) { keys.push("user:"+id+":unread","user:"+id+":community-notifications"); indexes.set(id,[keys.length-1,keys.length]); }
    const [unread,notification] = indexes.get(id);
    delivery.unreadKeys.push(unread); delivery.notificationKeys.push(notification);
  }
  keys.push(...ids.map(id=>"policy:"+id));
  await redis(["SET",key,before]);
  await Promise.all(deliveries.map((delivery,i)=>redis(["SET",keys[2+i*3],delivery.expected])));
  const args = [before,after,JSON.stringify(deliveries),announcement];
  const start = performance.now();
  assert.equal(await evalLua(script,keys,args),"1");
  const elapsed = performance.now()-start;
  console.log("Maximum community broadcast: "+elapsed.toFixed(1)+" ms, "+keys.length+" Redis keys, 5100 recipient-group deliveries");
  assert.ok(elapsed < 10000, "disposable Redis transaction must complete within 10 seconds");
  assert.equal(await evalLua(script,keys,[after,after,args[2],announcement]),"2");
  let count = 0;
  for (let offset = 0; offset < members.length; offset += 50) {
    const counts = await Promise.all(members.slice(offset,offset+50).map(id=>redis(["ZCARD","user:"+id+":community-notifications"])));
    count += counts.reduce((total,value)=>total+Number(value),0);
  }
  assert.equal(count,5100);
});

test("Redis Lua integration: password reset token consumption is atomic and single-use", { skip: !enabled }, async () => {
  const script = lua("src/app/api/auth/password-reset/confirm/route.ts", "consumeResetToken");
  await redis(["FLUSHDB"]);
  const tokenKey = "password-reset:token-hash";
  const userKey = "user:u1";
  const resetRecord = JSON.stringify({ userId: "u1", emailHash: "email-hash", createdAt: 100 });
  const oldUser = JSON.stringify({ id: "u1", email: "u1@example.test", password: "old-hash" });
  const updatedUser = JSON.stringify({ id: "u1", email: "u1@example.test", password: "new-hash", passwordChangedAt: 200 });
  const latestKey = "password-reset:user:u1";
  await redis(["SET", tokenKey, resetRecord, "EX", "1800"]);
  await redis(["SET", latestKey, "token-hash", "EX", "1800"]);
  await redis(["SET", userKey, oldUser]);

  const consumed = await evalLua(script, [tokenKey, userKey, latestKey], [resetRecord, oldUser, updatedUser, "token-hash"]);
  assert.equal(consumed, "1");
  assert.equal(await redis(["GET", userKey]), updatedUser);
  assert.equal(await redis(["EXISTS", tokenKey]), "0");
  assert.equal(await redis(["EXISTS", latestKey]), "0");

  const replay = await evalLua(script, [tokenKey, userKey, latestKey], [resetRecord, updatedUser, oldUser, "token-hash"]);
  assert.equal(replay, "0", "a reset token cannot be consumed twice");
});


test("Redis Lua integration: community creation checks every selected group and commits all membership indexes atomically", { skip: !enabled }, async () => {
  const script = lua("src/app/api/community/route.ts", "atomicCreateCommunity");
  await redis(["FLUSHDB"]);
  const communityKey = "community:c1";
  const groupKey = "group:g1";
  const globalCommunities = "communities";
  const ownerIndex = "user:owner:communities";
  const memberIndex = "user:member:communities";
  const beforeGroup = JSON.stringify({ id: "g1", creatorId: "owner", memberIds: ["owner", "member"] });
  const afterGroup = JSON.stringify({ id: "g1", creatorId: "owner", memberIds: ["owner", "member"], communityId: "c1" });
  const community = JSON.stringify({ id: "c1", ownerId: "owner", memberIds: ["owner", "member"], groupIds: ["g1"], announcements: [] });
  await redis(["SET", groupKey, beforeGroup]);

  const committed = await evalLua(script, [communityKey, globalCommunities, groupKey, ownerIndex, memberIndex,"policy:g1"], [
    community, JSON.stringify([beforeGroup]), JSON.stringify([afterGroup]), JSON.stringify(["owner", "member"]),
  ]);
  assert.equal(committed, "1");
  assert.equal(await redis(["GET", communityKey]), community);
  assert.equal(await redis(["GET", groupKey]), afterGroup);
  assert.equal(await redis(["SISMEMBER", globalCommunities, "c1"]), "1");
  assert.equal(await redis(["SISMEMBER", ownerIndex, "c1"]), "1");
  assert.equal(await redis(["SISMEMBER", memberIndex, "c1"]), "1");

  const stale = await evalLua(script, ["community:c2", globalCommunities, groupKey, "user:owner:communities","policy:g1"], [
    JSON.stringify({ id: "c2" }), JSON.stringify([beforeGroup]), JSON.stringify([JSON.stringify({ id: "g1", communityId: "c2" })]), JSON.stringify(["owner"]),
  ]);
  assert.equal(stale, "0", "a stale selected-group version cannot create a competing community");
  assert.equal(await redis(["EXISTS", "community:c2"]), "0");
});


test("Redis Lua integration: SuperAdmin account moderation compare-and-set prevents stale profile overwrites", { skip: !enabled }, async () => {
  const script = lua("src/app/api/superadmin/overview/route.ts", "atomicUserModeration");
  await redis(["FLUSHDB"]);
  const key = "user:u1";
  const auditKey = "superadmin:audit:moderation";
  const auditIndex = "superadmin:audit:index";
  const original = JSON.stringify({ id: "u1", email: "u1@example.test", name: "Before", password: "hash" });
  const suspended = JSON.stringify({ id: "u1", email: "u1@example.test", name: "Before", password: "hash", suspendedAt: 123 });
  const staleUpdated = JSON.stringify({ id: "u1", email: "u1@example.test", name: "Stale", password: "hash" });
  await redis(["SET", key, original]);

  const audit = JSON.stringify({ actorId: "root", action: "suspend", targetUserId: "u1" });
  const committed = await evalLua(script, [key, auditKey, auditIndex], [original, suspended, audit, "1800", "123", auditKey]);
  assert.equal(committed, "1");
  assert.equal(await redis(["GET", auditKey]), audit, "the audit event is committed with the account mutation");
  assert.equal(await redis(["ZSCORE", auditIndex, auditKey]), "123", "the audit index is committed atomically");
  const stale = await evalLua(script, [key, auditKey, auditIndex], [original, staleUpdated, "stale-audit", "1800", "124", "stale-audit-key"]);
  assert.equal(stale, "0");
  assert.equal(await redis(["GET", key]), suspended, "stale moderation must not overwrite the committed suspension");
  assert.equal(await redis(["GET", auditKey]), audit, "stale moderation must not overwrite the audit record");
});


test("Redis Lua integration: community group creation atomically updates community, group and member indexes", { skip: !enabled }, async () => {
  const script = lua("src/app/api/community/[communityId]/groups/route.ts", "createCommunityGroup");
  await redis(["FLUSHDB"]);
  const communityKey = "community:c1";
  const groupKey = "group:g1";
  const memberSet = "group:g1:members";
  const ownerGroupIndex = "user:owner:groups";
  const memberGroupIndex = "user:member:groups";
  const ownerCommunityIndex = "user:owner:communities";
  const beforeCommunity = JSON.stringify({ id: "c1", ownerId: "owner", adminIds: ["owner"], memberIds: ["owner", "member"], groupIds: [] });
  const afterCommunity = JSON.stringify({ id: "c1", ownerId: "owner", adminIds: ["owner"], memberIds: ["owner", "member"], groupIds: ["g1"] });
  const group = JSON.stringify({ id: "g1", communityId: "c1", creatorId: "owner", memberIds: ["owner", "member"] });
  await redis(["SET", communityKey, beforeCommunity]);

  const result = await evalLua(script, [communityKey, groupKey, "groups", memberSet, ownerGroupIndex, memberGroupIndex, ownerCommunityIndex,"retired:g1","history:g1","outbox:g1","archive:g1","features:g1","policy:g1"], [
    beforeCommunity, afterCommunity, group, JSON.stringify(["owner", "member"]), "g1", "c1","1",
  ]);
  assert.equal(result, "1");
  assert.equal(await redis(["GET", communityKey]), afterCommunity);
  assert.equal(await redis(["GET", groupKey]), group);
  assert.equal(await redis(["SISMEMBER", "groups", "g1"]), "1");
  assert.equal(await redis(["SISMEMBER", memberSet, "member"]), "1");
  assert.equal(await redis(["SISMEMBER", ownerGroupIndex, "g1"]), "1");
  assert.equal(await redis(["SISMEMBER", memberGroupIndex, "g1"]), "1");
  assert.equal(await redis(["SISMEMBER", ownerCommunityIndex, "c1"]), "1");

  const stale = await evalLua(script, [communityKey, "group:g2", "groups", "group:g2:members", "user:owner:groups", ownerCommunityIndex,"retired:g2","history:g2","outbox:g2","archive:g2","features:g2","policy:g1","policy:g2"], [
    JSON.stringify({ id: "stale" }), afterCommunity, JSON.stringify({ id: "g2" }), JSON.stringify(["owner"]), "g2", "c1","2",
  ]);
  assert.equal(stale, "0", "a stale community revision must not create a detached group");
  assert.equal(await redis(["EXISTS", "group:g2"]), "0");
});


test("Redis Lua integration: deleting the last member unlinks its group from the community in the same transaction", { skip: !enabled }, async () => {
  const script = lua("src/app/api/group/[groupId]/manage/route.ts", "atomicGroupMutation");
  await redis(["FLUSHDB"]);
  const groupKey = "group:g1";
  const membersKey = "group:g1:members";
  const actorGroupsKey = "user:owner:groups";
  const messagesKey = "chat:group--g1:messages";
  const featuresKey = "group:g1:features";
  const communityKey = "community:c1";
  const globalGroupsKey = "groups";
  const group = JSON.stringify({ id: "g1", creatorId: "owner", memberIds: ["owner"], communityId: "c1" });
  const community = JSON.stringify({ id: "c1", groupIds: ["g1"], memberIds: ["owner"] });
  const updatedCommunity = JSON.stringify({ id: "c1", groupIds: [], memberIds: ["owner"] });
  await redis(["SET", groupKey, group]);
  await redis(["SADD", membersKey, "owner"]);
  await redis(["SADD", actorGroupsKey, "g1"]);
  await redis(["SADD", globalGroupsKey, "g1"]);
  await redis(["SET", communityKey, community]);

  const result = await evalLua(script, [groupKey, membersKey, actorGroupsKey, messagesKey, featuresKey, actorGroupsKey, communityKey, globalGroupsKey,"policy:group","archive:group","retired:groups","outbox:group","retired:identity"], [
    group, "leave", "", "owner", "g1", JSON.stringify(["owner"]), "", "true",
    community, updatedCommunity, "true","2000",
  ]);
  assert.equal(result, "1");
  assert.equal(await redis(["EXISTS", groupKey]), "0");
  assert.equal(await redis(["GET", communityKey]), updatedCommunity);
  assert.equal(await redis(["SISMEMBER", globalGroupsKey, "g1"]), "0");
  assert.equal(await redis(["SISMEMBER", actorGroupsKey, "g1"]), "0");
});

test("Redis Lua integration: issuing a new password reset invalidates the previous token atomically", { skip: !enabled }, async () => {
  const issue = lua("src/app/api/auth/password-reset/request/route.ts", "issueResetToken");
  const cleanup = lua("src/app/api/auth/password-reset/request/route.ts", "cleanupResetToken");
  await redis(["FLUSHDB"]);
  const previousKey = "password-reset:previous-hash";
  const latestKey = "password-reset:user:u1";
  const nextKey = "password-reset:next-hash";
  await redis(["SET", previousKey, "previous-record", "EX", "1800"]);
  await redis(["SET", latestKey, "previous-hash", "EX", "1800"]);

  const issued = await evalLua(issue, [nextKey, latestKey], ['{"userId":"u1"}', "1800", "next-hash"]);
  assert.equal(issued, "1");
  assert.equal(await redis(["EXISTS", previousKey]), "0");
  assert.equal(await redis(["GET", nextKey]), '{"userId":"u1"}');
  assert.equal(await redis(["GET", latestKey]), "next-hash");

  const staleCleanup = await evalLua(cleanup, [previousKey, latestKey], ["previous-hash"]);
  assert.equal(staleCleanup, "0", "failed delivery for an older request must not erase a newer token");
  assert.equal(await redis(["GET", latestKey]), "next-hash");
});


test("Redis Lua integration: MFA challenge, counter and recovery consumption are atomic", { skip: !enabled }, async () => {
  const counter = lua("src/lib/totp.ts", "consumeTotpCounterScript");
  const recovery = lua("src/lib/totp.ts", "consumeRecoveryCodeScript");
  await redis(["FLUSHDB"]);
  const key = "user:auth-user", challenge = "auth:mfa:challenge:test";
  const binding = ["encrypted-secret", "7", "auth-user"];
  await redis(["SET", key, JSON.stringify({ id: "auth-user", password: "private-hash", auth: { sessionVersion: 7 }, security: { twoFactorEnabled: true, totpSecretEncrypted: binding[0], lastTotpCounter: 10, recoveryCodeHashes: ["a", "b"], legacyRecoveryCodeHashes: ["legacy"] } })]);
  await redis(["SET", challenge, "other", "EX", "300"]);
  const args = ["11", ...binding, "", "verify"];
  assert.equal(await evalLua(counter, [key, challenge], args), "0");
  await redis(["SET", challenge, "auth-user", "EX", "300"]);
  const results = await Promise.all([evalLua(counter, [key, challenge], args), evalLua(counter, [key, challenge], args)]);
  assert.deepEqual(results.sort(), ["0", "1"]);
  assert.equal(await redis(["EXISTS", challenge]), "0");
  assert.equal(await evalLua(counter, [key], args), "0");
  assert.equal(await evalLua(counter, [key], ["12", binding[0], "6", binding[2], "", "verify"]), "0");
  assert.equal(await evalLua(recovery, [key], ["a", ...binding, "", "verify"]), "1");
  assert.equal(await evalLua(recovery, [key], ["a", ...binding, "", "verify"]), "0");
  assert.equal(await evalLua(recovery, [key], ["unmatched", ...binding, "legacy", "verify"]), "1");
  assert.equal(await evalLua(recovery, [key], ["unmatched", ...binding, "legacy", "verify"]), "0");
  const stored = JSON.parse(await redis(["GET", key]));
  assert.deepEqual(stored.security.recoveryCodeHashes, ["b"]);
  assert.equal(stored.password, "private-hash");
});

test("Redis Lua integration: enrollment and disable preserve user records and revoke sessions", { skip: !enabled }, async () => {
  const enable = lua("src/app/api/auth/totp/route.ts", "enableTotpScript");
  const disable = lua("src/lib/totp.ts", "consumeRecoveryCodeScript");
  await redis(["FLUSHDB"]);
  const key = "user:auth-user", pending = "user:auth-user:totp:pending";
  const secret = "encrypted-secret-test", now = Date.now();
  await redis(["SET", key, JSON.stringify({ id: "auth-user", name: "Keep this name", password: "private-hash", preferences: { theme: "dark" } })]);
  const args = [secret, String(now), "100", JSON.stringify(["a", "b"]), "auth-user", "0"];
  await redis(["SET", pending, JSON.stringify({ encryptedSecret: secret, createdAt: now, sessionVersion: 9 })]);
  assert.equal(await evalLua(enable, [pending, key], args), "0", "stale enrollment revision cannot enable MFA");
  await redis(["SET", pending, JSON.stringify({ encryptedSecret: secret, createdAt: now, sessionVersion: 0 })]);
  assert.equal(await evalLua(enable, [pending, key], args), "1");
  assert.equal(await redis(["EXISTS", pending]), "0");
  assert.equal(await evalLua(enable, [pending, key], args), "0");
  let stored = JSON.parse(await redis(["GET", key]));
  assert.equal(stored.auth.sessionVersion, 1);
  assert.equal(stored.security.lastTotpCounter, 100);
  assert.deepEqual(stored.security.recoveryCodeHashes, ["a", "b"]);
  const disableArgs = ["a", secret, "1", "auth-user", "", "disable"];
  assert.equal(await evalLua(disable, [key], ["wrong", ...disableArgs.slice(1)]), "0");
  const results = await Promise.all([evalLua(disable, [key], disableArgs), evalLua(disable, [key], disableArgs)]);
  assert.deepEqual(results.sort(), ["0", "1"]);
  stored = JSON.parse(await redis(["GET", key]));
  assert.equal(stored.auth.sessionVersion, 2);
  assert.equal(stored.security.twoFactorEnabled, undefined);
  assert.equal(stored.security.totpSecretEncrypted, undefined);
  assert.equal(stored.security.recoveryCodeHashes, undefined);
  assert.equal(stored.name, "Keep this name");
  assert.equal(stored.password, "private-hash");
  assert.equal(stored.preferences.theme, "dark");
});

test("Redis Lua integration: legacy MFA migration is atomic and preserves unused recovery hashes", { skip: !enabled }, async () => {
  const migrate = lua("src/lib/migrate-legacy-mfa.ts", "migrate");
  await redis(["FLUSHDB"]);
  const key = "user:u1", recovery = "auth:totp:recovery:u1";
  const original = { id: "u1", password: "private-hash", auth: { sessionVersion: 4, totp: { enabled: true, encryptedSecret: "old", enabledAt: 123 } } };
  const args = ["u1", "old", "4", "new", "456", "100"];
  await redis(["SET", key, JSON.stringify(original)]);
  await redis(["SADD", recovery, "legacy-a", "legacy-b"]);
  assert.equal(await evalLua(migrate, [key, recovery], ["u1", "old", "3", ...args.slice(3)]), "0");
  await redis(["SET", key, JSON.stringify({ ...original, security: { twoFactorEnabled: true } })]);
  assert.equal(await evalLua(migrate, [key, recovery], args), "-1");
  assert.equal(await redis(["SCARD", recovery]), "2");
  await redis(["SET", key, JSON.stringify(original)]);
  const results = await Promise.all([evalLua(migrate, [key, recovery], args), evalLua(migrate, [key, recovery], args)]);
  assert.deepEqual(results.sort(), ["0", "1"]);
  const stored = JSON.parse(await redis(["GET", key]));
  assert.equal(stored.auth.sessionVersion, 5);
  assert.equal(stored.auth.totp, undefined);
  assert.equal(stored.security.totpSecretEncrypted, "new");
  assert.equal(stored.security.lastTotpCounter, 100);
  assert.deepEqual(stored.security.legacyRecoveryCodeHashes.sort(), ["legacy-a", "legacy-b"]);
  assert.equal(stored.password, "private-hash");
  assert.equal(await redis(["EXISTS", recovery]), "0");
});

test("Redis Lua integration: email OTP attempts and single-use consumption are atomic", { skip: !enabled }, async () => {
  const script = lua("src/lib/auth.ts", "consumeLoginOtp");
  await redis(["FLUSHDB"]);
  const key = "login:otp:email-hash";
  const token = "a".repeat(64);
  const now = Date.now();
  const validHash = "valid-code-hash";
  await redis(["SET", key, JSON.stringify({ hash: validHash, challengeToken: token, attempts: 0, createdAt: now }), "EX", "600"]);

  const wrong = await evalLua(script, [key], [token, "wrong-code-hash", String(now + 1000)]);
  assert.equal(wrong, "0");
  let record = JSON.parse(await redis(["GET", key]));
  assert.equal(record.attempts, 1, "an invalid attempt is incremented atomically");

  const wrongChallenge = await evalLua(script, [key], ["b".repeat(64), validHash, String(now + 1000)]);
  assert.equal(wrongChallenge, "0");
  record = JSON.parse(await redis(["GET", key]));
  assert.equal(record.attempts, 1, "a mismatched challenge token cannot alter the challenge");

  const [invalidConcurrent, validConcurrent] = await Promise.all([
    evalLua(script, [key], [token, "another-wrong-hash", String(now + 2000)]),
    evalLua(script, [key], [token, validHash, String(now + 2000)]),
  ]);
  assert.ok([invalidConcurrent, validConcurrent].includes("1"), "the valid request consumes the challenge");
  assert.equal(await redis(["EXISTS", key]), "0", "a racing invalid attempt cannot recreate a consumed OTP");

  await redis(["SET", key, JSON.stringify({ hash: validHash, challengeToken: token, attempts: 0, createdAt: now - 700000 }), "EX", "600"]);
  assert.equal(await evalLua(script, [key], [token, validHash, String(now)]), "0");
  assert.equal(await redis(["EXISTS", key]), "0", "expired challenges are removed");
});

test("Redis Lua integration: community poll and event fanout share votes and fail closed on unlink", { skip: !enabled }, async () => {
  const script = lua("src/app/api/community/[communityId]/features/route.ts", "atomicFeatureUpdate");
  await redis(["FLUSHDB"]);
  const community = JSON.stringify({id:"c1",groupIds:["g1","g2"],memberIds:["owner","member"]});
  const keys = ["community:c1:features","community:c1"];
  await redis(["SET",keys[1],community]);
  const deliveries = ["g1","g2"].map(id => {
    const expected = JSON.stringify({id,communityId:"c1"});
    const message = JSON.stringify({id:"m-"+id,featureId:"poll1",communityId:"c1",timestamp:100});
    keys.push("group:"+id,"chat:group--"+id+":messages","chat:group--"+id+":delivery:outbox");
    return {expected,timestamp:100,message,outbox:JSON.stringify({event:"incoming-message",payload:JSON.parse(message)})};
  });
  keys.push("policy:g1","policy:g2");
  await redis(["SET",keys[2],deliveries[0].expected]);
  await redis(["SET",keys[5],JSON.stringify({id:"g2",communityId:"other"})]);
  const poll = {id:"poll1",question:"Choose?",multiple:false,options:[{id:"a",label:"A",votes:[]},{id:"b",label:"B",votes:[]}]};
  const create = () => evalLua(script,keys,["owner","createPoll",JSON.stringify(poll),JSON.stringify(deliveries),community]).then(JSON.parse);
  assert.equal((await create()).error,"Community changed");
  assert.equal(await redis(["EXISTS",keys[0]]),"0");
  await redis(["SET",keys[5],deliveries[1].expected]);
  await redis(["SET","policy:g2","reserved"]);
  assert.equal((await create()).error,"PLAINTEXT_POLICY_BLOCKED");
  assert.equal(await redis(["EXISTS",keys[0]]),"0");
  assert.equal(await redis(["ZCARD",keys[3]]),"0");
  await redis(["DEL","policy:g2"]);
  assert.equal((await create()).result.id,"poll1");
  for (const i of [3,4,6,7]) assert.equal(await redis(["ZCARD",keys[i]]),"1");
  const update = (user,action,payload) => evalLua(script,[...keys.slice(0,2),"policy:g1","policy:g2"],[user,action,JSON.stringify(payload),"[]",community]).then(JSON.parse);
  await redis(["SET","policy:g1","reserved"]);
  assert.equal((await update("member","votePoll",{pollId:"poll1",optionIds:["a"]})).error,"PLAINTEXT_POLICY_BLOCKED");
  await redis(["DEL","policy:g1"]);
  await update("member","votePoll",{pollId:"poll1",optionIds:["a"]});
  const changed = await update("member","votePoll",{pollId:"poll1",optionIds:["b"]});
  assert.deepEqual(changed.result.options.map(o=>o.votes),[[],["member"]]);
  assert.equal((await update("member","votePoll",{pollId:"poll1",optionIds:["invalid"]})).error,"Invalid poll selection");
  const event = {id:"event1",title:"Planning",startsAt:Date.now()+60000,timeOptions:[],responses:{going:[],maybe:[],"not-going":[]}};
  await update("owner","createEvent",event);
  await update("member","respondEvent",{eventId:"event1",response:"going"});
  const attendance = await update("member","respondEvent",{eventId:"event1",response:"maybe"});
  assert.deepEqual(attendance.result.responses,{going:[],maybe:["member"],"not-going":[]});
  await redis(["SET",keys[1],JSON.stringify({id:"c1",memberIds:["owner"]})]);
  assert.equal((await update("member","votePoll",{pollId:"poll1",optionIds:["a"]})).error,"Community changed");
});

test("Redis Lua integration: community feature creation commits notifications and deduplicates retries", { skip: !enabled }, async () => {
  const script = lua("src/app/api/community/[communityId]/features/route.ts", "atomicFeatureUpdate");
  await redis(["FLUSHDB"]);
  const community = JSON.stringify({id:"c1",groupIds:["g1"],memberIds:["owner","member"]});
  const group = JSON.stringify({id:"g1",communityId:"c1",memberIds:["owner","member"]});
  const keys = ["community:c1:features","community:c1","group:g1","chat:group--g1:messages","chat:group--g1:delivery:outbox","user:member:unread","user:member:community-notifications","community:c1:feature-request:owner:req1","policy:g1"];
  const poll = {id:"poll1",question:"Choose?",multiple:false,options:[{id:"a",label:"A",votes:[]},{id:"b",label:"B",votes:[]}]};
  const message = JSON.stringify({id:"m1",featureId:"poll1",communityId:"c1",timestamp:100});
  const deliveries = [{chatId:"group--g1",expected:group,timestamp:100,message,outbox:message,notification:message,unreadKeys:[6],notificationKeys:[7]}];
  await redis(["SET",keys[1],community]);
  await redis(["SET",keys[2],group]);
  const args = ["owner","createPoll",JSON.stringify(poll),JSON.stringify(deliveries),community,"8","a".repeat(64)];
  await redis(["SET",keys[6],"wrong-type"]);
  assert.equal(JSON.parse(await evalLua(script,keys,args)).error,"Delivery storage unavailable");
  assert.equal(await redis(["EXISTS",keys[0]]),"0");
  assert.equal(await redis(["EXISTS",keys[7]]),"0");
  await redis(["DEL",keys[6]]);
  const results = await Promise.all([evalLua(script,keys,args),evalLua(script,keys,args)]);
  assert.equal(results.map(JSON.parse).filter(x=>x.replayed).length,1);
  assert.equal(JSON.parse(await redis(["GET",keys[0]])).polls.length,1);
  for (const i of [3,4,6]) assert.equal(await redis(["ZCARD",keys[i]]),"1");
  assert.equal(await redis(["HGET",keys[5],"group--g1"]),"1");
  assert.equal(JSON.parse(await evalLua(script,keys,[...args.slice(0,6),"b".repeat(64)])).error,"Request ID already used");
  assert.equal(await redis(["ZCARD",keys[6]]),"1");
  assert.equal(await redis(["HGET",keys[5],"group--g1"]),"1");
});

test("Redis Lua integration: attachment claim is atomic with community broadcast and expiry registration", { skip: !enabled }, async () => {
  const script=lua("src/app/api/community/[communityId]/announcements/route.ts","appendAnnouncement");
  await redis(["FLUSHDB"]);
  const community=JSON.stringify({id:"c1",groupIds:["g1"],announcements:[]});
  const group=JSON.stringify({id:"g1",communityId:"c1"});
  const attachment={id:"a1",communityId:"c1",blobUrl:"https://store.public.blob.vercel-storage.com/community-encrypted/a1.bin",expiresAt:Date.now()+90000,fileName:"notes.txt",fileSize:10};
  const announcement=JSON.stringify({id:"n1",text:"Attachment",attachment:{id:"a1",fileName:"notes.txt",fileSize:10}});
  const next=JSON.stringify({...JSON.parse(community),announcements:[JSON.parse(announcement)]});
  const message=JSON.stringify({id:"m1",receiverId:"group--g1",mediaUrl:"/api/community/c1/announcements?attachment=a1"});
  const deliveries=[{expected:group,chatId:"group--g1",timestamp:100,message,outbox:message}];
  const keys=["community:c1","community:c1:broadcast:owner:req","group:g1","chat:group--g1:messages","chat:group--g1:delivery:outbox","community:c1:attachment:a1","media:orphans","community:attachment-expiry","policy:g1"];
  const args=[community,next,JSON.stringify(deliveries),announcement,JSON.stringify(attachment),"6","7","8"];
  await redis(["SET",keys[0],community]); await redis(["SET",keys[2],group]);
  assert.equal(await evalLua(script,keys,args),"-1");
  assert.equal(await redis(["GET",keys[0]]),community);
  assert.equal(await redis(["ZCARD",keys[3]]),"0");
  await redis(["ZADD",keys[6],"100",attachment.blobUrl]);
  await redis(["SET","policy:g1","reserved"]);
  assert.equal(await evalLua(script,keys,args),"-2");
  assert.equal(await redis(["ZCARD",keys[6]]),"1");
  assert.equal(await redis(["EXISTS",keys[5]]),"0");
  await redis(["DEL","policy:g1"]);
  await redis(["SET",keys[7],"bad"]);
  assert.equal(await evalLua(script,keys,args),"-1");
  assert.equal(await redis(["EXISTS",keys[5]]),"0");
  await redis(["DEL",keys[7]]);
  assert.equal(await evalLua(script,keys,args),"1");
  assert.deepEqual(JSON.parse(await redis(["GET",keys[5]])),attachment);
  assert.equal(await redis(["ZCARD",keys[6]]),"0");
  assert.equal(await redis(["ZCARD",keys[7]]),"1");
  assert.equal(await redis(["ZCARD",keys[3]]),"1");
  assert.equal(await evalLua(script,keys,[next,...args.slice(1)]),"2");
  assert.equal(await redis(["ZCARD",keys[3]]),"1");
});


// Execute the actual passkey Lua bodies rather than duplicating their logic.
function passkeyScripts() {
  const source = fs.readFileSync(path.join(root, "src/lib/passkey-store.ts"), "utf8");
  const scripts = [...source.matchAll(/db\.eval\(\x60([\s\S]*?)\x60/g)].map(match => match[1]);
  assert.equal(scripts.length, 4);
  return scripts;
}

test("Redis passkeys: duplicate enrollment, stale session and foreign-owner revocation fail closed", { skip: !enabled }, async () => {
  await redis(["FLUSHDB"]);
  const [insert, modify] = passkeyScripts();
  const keys = ["passkey:credential:fixture", "passkey:user:owner", "user:owner"];
  const record = { id: "fixture", userId: "owner", origin: "https://example.test", publicKey: "fixture-public", counter: 0, name: "Laptop" };
  await redis(["SET", keys[2], JSON.stringify({ id: "owner", auth: { sessionVersion: 2 } })]);
  const enroll = version => evalLua(insert, keys, [JSON.stringify(record), record.id, record.userId, String(version)]);
  assert.equal(await enroll(1), "0");
  const results = await Promise.all([enroll(2), enroll(2)]);
  assert.deepEqual(results.sort(), ["0", "1"]);
  assert.equal(await evalLua(modify, keys.slice(0, 2), ["other", record.origin, record.id, ""]), "0");
  assert.equal(await evalLua(modify, keys.slice(0, 2), ["owner", "https://other.test", record.id, ""]), "0");
  assert.equal(await evalLua(modify, keys.slice(0, 2), ["owner", record.origin, record.id, "New name"]), "1");
  assert.equal(JSON.parse(await redis(["GET", keys[0]])).name, "New name");
  assert.equal(await evalLua(modify, keys.slice(0, 2), ["owner", record.origin, record.id, ""]), "1");
  assert.equal(await redis(["EXISTS", keys[0]]), "0");
  assert.equal(await redis(["SCARD", keys[1]]), "0");
});

test("Redis passkeys: competing signature counters, revoked credential and ticket replay", { skip: !enabled }, async () => {
  await redis(["FLUSHDB"]);
  const [, modify, issue, consume] = passkeyScripts();
  const credentialKey = "passkey:credential:fixture", indexKey = "passkey:user:owner", userKey = "user:owner";
  const record = { id: "fixture", userId: "owner", origin: "https://example.test", publicKey: "fixture-public", counter: 1 };
  const ticket = JSON.stringify({ userId: "owner", credentialId: record.id, origin: record.origin, authVersion: 2 });
  await redis(["SET", credentialKey, JSON.stringify(record)]);
  await redis(["SADD", indexKey, record.id]);
  await redis(["SET", userKey, JSON.stringify({ id: "owner", auth: { sessionVersion: 2 } })]);
  const attempt = (key, version = 2, oldCounter = 1) => evalLua(issue, [credentialKey, key, userKey], ["owner", record.publicKey, record.origin, String(oldCounter), "2", "1000", ticket, String(version), "60"]);
  assert.equal(await attempt("ticket:stale", 1), "0");
  const outcomes = await Promise.all([attempt("ticket:a"), attempt("ticket:b")]);
  assert.deepEqual(outcomes.slice().sort(), ["0", "1"]);
  const winner = outcomes[0] === "1" ? "ticket:a" : "ticket:b";
  const ttl = Number(await redis(["TTL", winner]));
  assert.ok(ttl > 0 && ttl <= 60);
  const consumed = await Promise.all([evalLua(consume, [winner], []), evalLua(consume, [winner], [])]);
  assert.equal(consumed.filter(value => value === ticket).length, 1);
  assert.equal(await redis(["EXISTS", winner]), "0");
  assert.equal(await evalLua(modify, [credentialKey, indexKey], ["owner", record.origin, record.id, ""]), "1");
  assert.equal(await attempt("ticket:revoked", 2, 2), "0");
});

test("Redis passkeys: atomic challenge consumption rejects concurrent reuse", { skip: !enabled }, async () => {
  await redis(["FLUSHDB"]);
  const script = lua("src/lib/passkey-policy.ts", "consume");
  const key = "passkey:challenge:fixture";
  const challenge = JSON.stringify({ purpose: "login", challenge: "fixture", origin: "https://example.test" });
  await redis(["SET", key, challenge, "EX", "120"]);
  const values = await Promise.all([evalLua(script, [key], []), evalLua(script, [key], [])]);
  assert.equal(values.filter(value => value === challenge).length, 1);
  assert.equal(await redis(["EXISTS", key]), "0");
});


test("E2EE device registry atomically consumes proof challenges, rejects duplicates and stale sessions, and retains revocation", { skip: !enabled }, async () => {
  await redis(["FLUSHDB"]);
  const register = lua("src/lib/e2ee/device-store.ts", "registerDeviceAtomic");
  const revoke = lua("src/lib/e2ee/device-store.ts", "revokeDeviceAtomic");
  const account = "user:fixture", registry = "e2ee:devices:fixture", challengeKey = "e2ee:challenge:fixture";
  const now = Date.now(), origin = "https://fixture.example";
  const device = { deviceId: "fixture-device", name: "Fixture", ed25519: "public-signing", curve25519: "public-exchange" };
  const challenge = { userId: "fixture", authVersion: 2, origin, challengeId: "fixture-challenge", expiresAt: now + 120000, device };
  const record = { ...device, createdAt: now, revokedAt: null, trust: "unverified" };
  const args = ["fixture", "2", challenge.challengeId, origin, String(now), JSON.stringify(record), "64", "10"];
  await redis(["SET", account, JSON.stringify({ id: "fixture", auth: { sessionVersion: 3 } })]);
  await redis(["SET", challengeKey, JSON.stringify(challenge)]);
  assert.equal(await evalLua(register, [challengeKey, registry, account], args), "0");
  await redis(["SET", account, JSON.stringify({ id: "fixture", auth: { sessionVersion: 2 } })]);
  const results = await Promise.all([evalLua(register, [challengeKey, registry, account], args), evalLua(register, [challengeKey, registry, account], args)]);
  assert.deepEqual(results.sort(), ["0", "1"]);
  assert.equal(await redis(["EXISTS", challengeKey]), "0");
  assert.equal(await evalLua(revoke, [registry, account], ["other", "2", device.deviceId, String(now)]), "0");
  assert.equal(await evalLua(revoke, [registry, account], ["fixture", "2", device.deviceId, String(now)]), "1");
  assert.equal(JSON.parse(await redis(["HGET", registry, device.deviceId])).revokedAt, now);
  await redis(["SET", challengeKey, JSON.stringify(challenge)]);
  assert.equal(await evalLua(register, [challengeKey, registry, account], args), "-1");
  assert.equal(JSON.parse(await redis(["HGET", registry, device.deviceId])).revokedAt, now);
});


test("E2EE initial key publication is atomic, immutable, idempotent and rejects revoked devices", { skip: !enabled }, async () => {
  await redis(["FLUSHDB"]);
  const script = lua("src/lib/e2ee/prekey-store.ts", "publishInitialKeysAtomic");
  const account = "user:fixture", registry = "e2ee:devices:fixture", key = "e2ee:initial-keys:fixture";
  const device = { deviceId: "fixture-device", ed25519: "signing", curve25519: "exchange", revokedAt: null };
  const args = ["fixture", "2", device.deviceId, device.ed25519, device.curve25519, '{"signed":"bundle"}'];
  await redis(["SET", account, JSON.stringify({ id: "fixture", auth: { sessionVersion: 2 } })]);
  await redis(["HSET", registry, device.deviceId, JSON.stringify(device)]);
  assert.deepEqual(await Promise.all([evalLua(script,[account,registry,key,"e2ee:claimed-prekeys:fixture"],args),evalLua(script,[account,registry,key,"e2ee:claimed-prekeys:fixture"],args)]), ["1","1"]);
  assert.equal(await evalLua(script,[account,registry,key,"e2ee:claimed-prekeys:fixture"],[...args.slice(0,5),'{"other":"bundle"}']), "-1");
  assert.equal(await evalLua(script,[account,registry,key,"e2ee:claimed-prekeys:fixture"],["fixture","3",...args.slice(2)]), "0");
  await redis(["HSET",registry,device.deviceId,JSON.stringify({...device,revokedAt:Date.now()})]);
  assert.equal(await evalLua(script,[account,registry,key,"e2ee:claimed-prekeys:fixture"],args), "0");
  assert.equal(await redis(["GET",key]),args[5]);
});


test("E2EE key distribution enforces mutual friendship, active signed identity, replay and atomic single-use claims", { skip: !enabled }, async () => {
  await redis(["FLUSHDB"]);
  const script = lua("src/lib/e2ee/distribution-store.ts", "distributeKeysAtomic");
  const sender = { deviceId:"sender-device", ed25519:"sender-signing", curve25519:"sender-exchange", revokedAt:null };
  const target = { deviceId:"target-device", ed25519:"target-signing", curve25519:"target-exchange", revokedAt:null };
  const signed = { device_id: target.deviceId, keys: { ["ed25519:"+target.deviceId]:target.ed25519, ["curve25519:"+target.deviceId]:target.curve25519 } };
  const bundle = { device_keys:signed, one_time_keys:{"signed_curve25519:a":{key:"prekey-a"}, "signed_curve25519:b":{key:"prekey-b"}}, fallback_keys:{"signed_curve25519:f":{key:"fallback"}} };
  const baseKeys=["user:alice","user:bob","registry:alice","registry:bob","user:alice:friends","user:bob:friends"];
  const args=["alice","bob","2",sender.deviceId,sender.ed25519,sender.curve25519];
  await redis(["SET",baseKeys[0],JSON.stringify({id:"alice",auth:{sessionVersion:2}})]);
  await redis(["SET",baseKeys[1],JSON.stringify({id:"bob"})]);
  await redis(["HSET",baseKeys[2],sender.deviceId,JSON.stringify(sender)]);
  await redis(["HSET",baseKeys[3],target.deviceId,JSON.stringify(target)]);
  await redis(["SET","bundle:bob",JSON.stringify(bundle)]);
  const generationKey="friendship:distribution";
  const call = async (action,nonce,generation="",timestamp=Date.now()) => (await evalLua(script,[...baseKeys,"nonce:"+nonce,"bundle:bob",...(action==="claim"?["claimed:bob","refill:bob"]:[]),generationKey],[...args,action,target.deviceId,String(timestamp),generation])).split("\n");
  assert.equal((await call("query","denied"))[0],"0");
  await redis(["SADD",baseKeys[4],"bob"]);
  assert.equal((await call("query","one-sided"))[0],"0");
  await redis(["SADD",baseKeys[5],"alice"]);
  const query=await call("query","query");
  assert.equal(query[0],"1");
  assert.deepEqual(JSON.parse(query[1]),{[target.deviceId]:signed});
  assert.equal((await call("query","query"))[0],"-1");
  const generation="b".repeat(64);
  await redis(["SET",generationKey,generation]);
  for(const action of ["query","claim"]){
    for(const [label,epoch,time] of [["old","",Date.now()],["past",generation,Date.now()-120000],["future",generation,Date.now()+120000]]){
      const nonce=action+"-"+label;
      assert.equal((await call(action,nonce,epoch,time))[0],"0");
      assert.equal(await redis(["EXISTS","nonce:"+nonce]),"0");
      assert.equal(await redis(["HLEN","claimed:bob"]),"0");
    }
  }
  const claims=await Promise.all([call("claim","claim1",generation),call("claim","claim2",generation),call("claim","claim3",generation)]);
  const values=claims.flatMap(result=>Object.values(JSON.parse(result[1])).flatMap(record=>Object.keys(record)));
  assert.deepEqual(values.sort(),["signed_curve25519:a","signed_curve25519:b"]);
  assert.equal((await call("claim","claim1",generation))[0],"-1");
  assert.deepEqual(JSON.parse((await call("claim","exhausted",generation))[1]),{});
  assert.equal(await redis(["HLEN","claimed:bob"]),"2");
  await redis(["SET","refill:bob",JSON.stringify({one_time_keys:{"signed_curve25519:c":{key:"new-prekey"}}})]);
  const replenished=await call("claim","refill",generation);
  assert.deepEqual(JSON.parse(replenished[1]),{[target.deviceId]:{"signed_curve25519:c":{key:"new-prekey"}}});
  await redis(["HSET",baseKeys[3],target.deviceId,JSON.stringify({...target,revokedAt:Date.now()})]);
  assert.deepEqual(JSON.parse((await call("query","revoked-target",generation))[1]),{});
  await redis(["HSET",baseKeys[2],sender.deviceId,JSON.stringify({...sender,revokedAt:Date.now()})]);
  assert.equal((await call("claim","revoked-sender",generation))[0],"0");
});

test("E2EE initial upload retries never count already claimed prekeys as available", { skip: !enabled }, async () => {
  await redis(["FLUSHDB"]);
  const script = lua("src/lib/e2ee/prekey-store.ts", "publishInitialKeysAtomic");
  const account="user:fixture", registry="registry:fixture", key="bundle:fixture", consumed="claimed:fixture";
  const device={deviceId:"fixture-device",ed25519:"signing",curve25519:"exchange",revokedAt:null};
  const bundle=JSON.stringify({one_time_keys:{a:{key:"a"},b:{key:"b"}}});
  const args=["fixture","2",device.deviceId,device.ed25519,device.curve25519,bundle];
  await redis(["SET",account,JSON.stringify({id:"fixture",auth:{sessionVersion:2}})]);
  await redis(["HSET",registry,device.deviceId,JSON.stringify(device)]);
  assert.equal(await evalLua(script,[account,registry,key,consumed],args),"3");
  await redis(["HSET",consumed,"a","1"]);
  assert.equal(await evalLua(script,[account,registry,key,consumed],args),"2");
  await redis(["HSET",consumed,"b","1"]);
  assert.equal(await evalLua(script,[account,registry,key,consumed],args),"1");
});


test("E2EE replenishment preserves initial keys, rejects identity reuse, counts only unclaimed keys and enforces revocation", { skip: !enabled }, async () => {
  await redis(["FLUSHDB"]);
  const script = lua("src/lib/e2ee/prekey-store.ts", "replenishKeysAtomic");
  const keys=["user:fixture","registry:fixture","bundle:fixture","claimed:fixture","refill:fixture"];
  const device={deviceId:"fixture-device",ed25519:"signing",curve25519:"exchange",revokedAt:null};
  const initial={one_time_keys:{a:{key:"a"}},fallback_keys:{f:{key:"fallback"}}};
  await redis(["SET",keys[0],JSON.stringify({id:"fixture",auth:{sessionVersion:2}})]);
  await redis(["HSET",keys[1],device.deviceId,JSON.stringify(device)]);
  const base=["fixture","2",device.deviceId];
  const count=()=>evalLua(script,keys,[...base,"count"]);
  const refill=(upload)=>evalLua(script,keys,[...base,"refill",device.ed25519,device.curve25519,JSON.stringify(upload)]);
  assert.equal(await count(),"-3");
  await redis(["SET",keys[2],JSON.stringify(initial)]);
  assert.equal(await count(),"2");
  await redis(["HSET",keys[3],"a","1"]);
  assert.equal(await count(),"1");
  const next={one_time_keys:{b:{key:"b"},c:{key:"c"}}};
  assert.deepEqual(await Promise.all([refill(next),refill(next)]),["3","3"]);
  assert.equal(await redis(["GET",keys[2]]),JSON.stringify(initial));
  assert.equal(await refill({one_time_keys:{b:{key:"changed"}}}),"-1");
  assert.equal(await refill({one_time_keys:{d:{key:"a"}}}),"-1");
  assert.equal(await refill({one_time_keys:{d:{key:"fallback"}}}),"-1");
  await redis(["HSET",keys[3],"b","1"]);
  assert.equal(await refill(next),"2");
  assert.equal(await count(),"2");
  await redis(["HSET",keys[1],device.deviceId,JSON.stringify({...device,revokedAt:Date.now()})]);
  assert.equal(await refill({one_time_keys:{d:{key:"d"}}}),"0");
  assert.equal(await count(),"0");
});


test("E2EE device inbox scopes delivery, preserves pending events until acknowledgement, deduplicates retries and rejects revoked devices", { skip: !enabled }, async () => {
  await redis(["FLUSHDB"]);
  const script=lua("src/lib/e2ee/device-event-store.ts","deviceEventAtomic");
  const a={deviceId:"alice-device",ed25519:"sign-a",curve25519:"curve-a",revokedAt:null};
  const b={deviceId:"bob-device",ed25519:"sign-b",curve25519:"curve-b",revokedAt:null};
  const now=Date.now(), inbox="inbox:bob";
  await redis(["SET","user:alice",JSON.stringify({id:"alice",auth:{sessionVersion:2}})]);
  await redis(["SET","user:bob",JSON.stringify({id:"bob",auth:{sessionVersion:3}})]);
  await redis(["HSET","registry:alice",a.deviceId,JSON.stringify(a)]);
  await redis(["HSET","registry:bob",b.deviceId,JSON.stringify(b)]);
  const record={eventId:"fixture-event",senderAccountId:"alice",senderDeviceId:a.deviceId,recipientAccountId:"bob",recipientDeviceId:b.deviceId,state:"pending",generation:"",queuedAt:now,expiresAt:now+604800000,fingerprint:"fixture-fingerprint",envelope:{senderKey:a.curve25519,recipientKey:b.curve25519,body:"ciphertext-only"},proof:{signature:"signature",createdAt:now,timestamp:now}};
  async function call(action, nonce, payload=record, key="event:1", time=now, version,generation="",fingerprint="") {
    const sending=action==="send", actor=sending?"alice":"bob", peer=sending?"bob":"alice", own=sending?a:b, other=sending?b:a;
    const keys=["user:"+actor,"user:"+peer,"registry:"+actor,"registry:"+peer,"friends:"+actor,"friends:"+peer,"nonce:"+nonce,inbox,"friendship:device-event"];
    const args=[actor,peer,String(version??(sending?2:3)),own.deviceId,own.ed25519,own.curve25519,other.deviceId,other.ed25519,other.curve25519,action,String(time),key,JSON.stringify(payload),generation,fingerprint];
    const [status,body]=(await evalLua(script,keys,args)).split("\n");
    return [Number(status),JSON.parse(body)];
  }
  assert.equal((await call("send","denied"))[0],0);
  await redis(["SADD","friends:alice","bob"]);
  await redis(["SADD","friends:bob","alice"]);
  assert.equal((await call("send","stale",record,"event:1",now,4))[0],0);
  const sends=await Promise.all([call("send","send-a"),call("send","send-b")]);
  assert.deepEqual(sends,[[1,{state:"pending"}],[1,{state:"pending"}]]);
  assert.equal(await redis(["HLEN",inbox]),"1");
  assert.equal((await call("send","send-a"))[0],-1);
  assert.equal((await call("send","changed",{...record,fingerprint:"different"}))[0],-2);
  assert.equal((await call("pull","pull-1"))[1].events[0].envelope.body,"ciphertext-only");
  assert.equal((await call("pull","pull-2"))[1].events.length,1);
  assert.equal((await call("ack","wrong-id",record,"missing"))[0],-3);
  assert.deepEqual(await call("ack","ack-1"),[1,{state:"acknowledged"}]);
  assert.deepEqual(await call("ack","ack-2"),[1,{state:"acknowledged"}]);
  assert.deepEqual(await call("send","retry"),[1,{state:"acknowledged"}]);
  const saved=JSON.parse(await redis(["HGET",inbox,"event:1"]));
  assert.equal(saved.envelope,undefined);
  assert.equal(saved.proof,undefined);
  assert.deepEqual((await call("pull","after-ack"))[1].events,{});
  assert.equal((await call("send","expired",record,"event:2",now+600001))[0],0);
  assert.equal(await redis(["EXISTS","nonce:expired"]),"0");
  assert.equal((await call("send","pending-old",record,"event:old"))[0],1);
  const generation="a".repeat(64);
  await redis(["SET","friendship:device-event",generation]);
  for(const action of ["send","pull","ack"]){
    assert.equal((await call(action,"stale-epoch-"+action,record,"event:old"))[0],0);
    assert.equal(await redis(["EXISTS","nonce:stale-epoch-"+action]),"0");
  }
  assert.deepEqual((await call("pull","new-epoch-empty",record,"event:old",now,undefined,generation))[1].events,{});
  assert.equal((await call("ack","wrong-epoch",record,"event:old",now,undefined,generation))[0],0);
  const fresh={...record,generation};
  assert.equal((await call("send","new-epoch-send",fresh,"event:new",now,undefined,generation))[0],1);
  assert.equal((await call("pull","new-epoch-pull",fresh,"event:new",now,undefined,generation))[1].events[0].generation,generation);
  assert.equal(JSON.parse(await redis(["HGET",inbox,"event:old"])).state,"pending");
  const beforeDiscard=await redis(["HGET",inbox,"event:new"]);
  assert.equal((await call("discard","wrong-fingerprint",fresh,"event:new",now,undefined,generation,"wrong"))[0],-2);
  assert.equal(await redis(["HGET",inbox,"event:new"]),beforeDiscard);
  assert.equal((await call("discard","wrong-generation",fresh,"event:new",now,undefined,"",fresh.fingerprint))[0],0);
  assert.equal(await redis(["EXISTS","nonce:wrong-generation"]),"0");
  assert.deepEqual(await call("discard","recover",fresh,"event:new",now,undefined,generation,fresh.fingerprint),[1,{state:"discarded"}]);
  assert.deepEqual(await call("discard","recover-retry",fresh,"event:new",now,undefined,generation,fresh.fingerprint),[1,{state:"discarded"}]);
  assert.equal((await call("ack","no-false-ack",fresh,"event:new",now,undefined,generation))[0],-2);
  assert.deepEqual(await call("send","sender-retry",fresh,"event:new",now,undefined,generation),[1,{state:"discarded"}]);
  assert.deepEqual((await call("pull","after-discard",fresh,"event:new",now,undefined,generation))[1].events,{});
  const discarded=JSON.parse(await redis(["HGET",inbox,"event:new"]));
  assert.equal(discarded.envelope,undefined);
  assert.equal(discarded.proof,undefined);
  assert.equal(discarded.acknowledgedAt,undefined);
  assert.ok(discarded.discardedAt>=now);
  assert.equal((await call("discard","already-acked",record,"event:1",now,undefined,generation,record.fingerprint))[0],0);
  await redis(["HSET","registry:alice",a.deviceId,JSON.stringify({...a,revokedAt:now})]);
  assert.equal((await call("pull","revoked"))[0],0);
});


test("experimental ciphertext history is roster-bound, device-scoped, idempotent and fail-closed", {skip:!enabled}, async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/lib/e2ee/message-store.ts","experimentalMessageAtomic");
  const a={deviceId:"alice-device",ed25519:"sign-a",curve25519:"curve-a",revokedAt:null};
  const b={deviceId:"bob-device",ed25519:"sign-b",curve25519:"curve-b",revokedAt:null};
  const other={deviceId:"bob-other-device",ed25519:"sign-c",curve25519:"curve-c",revokedAt:null};
  const now=Date.now(), room="fixture-room";
  await redis(["SET","user:alice",JSON.stringify({id:"alice",auth:{sessionVersion:2}})]);
  await redis(["SET","user:bob",JSON.stringify({id:"bob",auth:{sessionVersion:3}})]);
  await redis(["HSET","registry:alice",a.deviceId,JSON.stringify(a)]);
  await redis(["HSET","registry:bob",b.deviceId,JSON.stringify(b)]);
  const record={eventId:"fixture-event",roomId:room,senderAccountId:"alice",peerAccountId:"bob",senderDeviceId:a.deviceId,content:{device_id:a.deviceId,sender_key:a.curve25519,ciphertext:"encrypted-only"},recipients:[{deviceId:b.deviceId,ed25519:b.ed25519,curve25519:b.curve25519}],fingerprint:"fixture",createdAt:now-1000,expiresAt:now-1000+604800000,proof:{timestamp:now}};
  async function call(action,nonce,options={}){
    const actor=options.actor||"alice",peer=actor==="alice"?"bob":"alice",own=options.device||(actor==="alice"?a:b);
    const keys=["user:"+actor,"user:"+peer,"registry:"+actor,"registry:"+peer,"friends:"+actor,"friends:"+peer,"nonce:"+nonce,options.generation?"history:"+options.generation:"history",options.generation?"sequence:"+options.generation:"sequence","friendship:message","policy:message"];
    if(options.mode==="direct"){
      keys[7]="direct-history:"+options.generation;keys[8]="direct-sequence:"+options.generation;
      keys.push("direct-index:"+options.generation,"direct-expiry:"+options.generation,"direct-version:"+options.generation);
    }
    const args=[actor,peer,String(options.version??(actor==="alice"?2:3)),own.deviceId,own.ed25519,own.curve25519,action,String(options.now??now),room,options.key||"event:1",JSON.stringify(options.record||record),String(options.after??0),options.generation??"",options.mode||"experimental",options.policy||"",options.activationId||""];
    const [status,body]=(await evalLua(script,keys,args)).split("\n");
    return [Number(status),JSON.parse(body)];
  }
  assert.equal((await call("send","denied"))[0],0);
  await redis(["SADD","friends:alice","bob"]);
  await redis(["SADD","friends:bob","alice"]);
  assert.equal((await call("send","stale",{version:1}))[0],0);
  await redis(["SET","policy:message","reserved"]);
  assert.equal((await call("send","reserved-send"))[0],0);
  assert.equal((await call("history","reserved-history",{actor:"bob"}))[0],0);
  assert.equal(await redis(["EXISTS","nonce:reserved-send"]),"0");
  assert.equal(await redis(["EXISTS","nonce:reserved-history"]),"0");
  await redis(["DEL","policy:message"]);
  // An app worker can pass signature validation and then stall before Redis.
  // Both send and history must reject stale/future signed requests without
  // consuming a nonce, allocating a sequence or pruning expired rows.
  await redis(["HSET","history","expired-fixture",JSON.stringify({...record,expiresAt:now-1})]);
  for(const action of ["send","history"]){
    for(const [label,signedAt] of [["past",Date.now()-120000],["future",Date.now()+120000]]){
      const nonce=action+"-"+label;
      assert.equal((await call(action,nonce,{now:signedAt}))[0],0);
      assert.equal(await redis(["EXISTS","nonce:"+nonce]),"0");
      assert.equal(await redis(["HEXISTS","history","expired-fixture"]),"1");
      assert.equal(await redis(["EXISTS","sequence"]),"0");
    }
  }
  for(const [label,invalid] of [
    ["expired",{...record,createdAt:now-604800001,expiresAt:now-1}],
    ["future-created",{...record,createdAt:now+120000,expiresAt:now+120000+604800000}],
    ["bad-retention",{...record,expiresAt:record.expiresAt+1}],
    ["bad-proof-time",{...record,proof:{timestamp:now-1}}],
  ]){
    assert.equal((await call("send",label,{record:invalid}))[0],0);
    assert.equal(await redis(["EXISTS","nonce:"+label]),"0");
    assert.equal(await redis(["HEXISTS","history","expired-fixture"]),"1");
    assert.equal(await redis(["EXISTS","sequence"]),"0");
  }
  const sends=await Promise.all([call("send","one"),call("send","two")]);
  assert.equal(sends.filter(result=>result[1].duplicate===false).length,1);
  assert.equal(sends.filter(result=>result[1].duplicate===true).length,1);
  assert.equal(await redis(["HLEN","history"]),"1");
  assert.equal(await redis(["HEXISTS","history","expired-fixture"]),"0");
  const committed=JSON.parse(await redis(["HGET","history","event:1"]));
  assert.ok(committed.queuedAt>=now && committed.queuedAt<=Date.now()+1000);
  assert.equal((await call("send","one"))[0],-1);
  assert.equal((await call("send","conflict",{record:{...record,fingerprint:"changed"}}))[0],-2);
  const page=(await call("history","bob-history",{actor:"bob"}))[1];
  assert.equal(page.events[0].content.ciphertext,"encrypted-only");
  assert.equal(page.nextAfter,1);
  assert.deepEqual((await call("history","bob-after",{actor:"bob",after:1}))[1].events,{});
  await redis(["HSET","registry:bob",other.deviceId,JSON.stringify(other)]);
  assert.deepEqual((await call("history","new-device",{actor:"bob",device:other}))[1].events,{});
  assert.equal((await call("send","new-roster",{key:"event:2"}))[0],-3);
  const revised={...record,eventId:"second",fingerprint:"second",recipients:[...record.recipients,{deviceId:other.deviceId,ed25519:other.ed25519,curve25519:other.curve25519}]};
  assert.equal((await call("send","new-complete",{key:"event:2",record:revised}))[0],1);
  assert.equal((await call("history","new-device-second",{actor:"bob",device:other}))[1].events.length,1);
  await redis(["HSET","registry:bob",b.deviceId,JSON.stringify({...b,revokedAt:now})]);
  assert.equal((await call("history","revoked",{actor:"bob"}))[0],0);
  assert.equal((await call("send","revoked-roster",{key:"event:3",record:revised}))[0],-3);
  const sibling={deviceId:"alice-sibling",ed25519:"sign-sibling",curve25519:"curve-sibling",revokedAt:null};
  await redis(["HSET","registry:alice",sibling.deviceId,JSON.stringify(sibling)]);
  assert.deepEqual((await call("history","sibling-legacy",{device:sibling}))[1].events,{});
  const peerOnly={...record,eventId:"third",fingerprint:"third",recipients:[revised.recipients[1]]};
  assert.equal((await call("send","sibling-omitted",{key:"event:3",record:peerOnly}))[0],-3);
  const multi={...peerOnly,ownRecipients:[{deviceId:sibling.deviceId,ed25519:sibling.ed25519,curve25519:sibling.curve25519}]};
  assert.equal((await call("send","sibling-complete",{key:"event:3",record:multi}))[0],1);
  assert.equal((await call("history","sibling-authorized",{device:sibling}))[1].events.length,1);
  await redis(["HSET","registry:alice",sibling.deviceId,JSON.stringify({...sibling,revokedAt:now})]);
  assert.equal((await call("history","sibling-revoked",{device:sibling}))[0],0);
  await redis(["SREM","friends:alice","bob"]);
  assert.equal((await call("history","removed-friend",{actor:"bob",device:other}))[0],0);
  await redis(["SADD","friends:alice","bob"]);
  await redis(["SET","friendship:message","a".repeat(64)]);
  assert.equal((await call("history","old-epoch-read",{actor:"bob",device:other}))[0],0);
  assert.equal((await call("send","old-epoch-write",{record:revised}))[0],0);
  assert.equal(await redis(["EXISTS","nonce:old-epoch-read","nonce:old-epoch-write"]),"0");
  assert.equal(await redis(["HLEN","history"]),"3");
  const fresh=await call("history","current-epoch",{actor:"bob",device:other,generation:"a".repeat(64)});
  assert.equal(fresh[0],1);
  assert.deepEqual(fresh[1].events,{});
  const generation="a".repeat(64),activationId="c".repeat(32);
  const directPolicy="chatplus-e2ee-direct-v2:"+JSON.stringify({version:1,mode:"encrypted-direct",participants:["alice","bob"],generation,activationId,roomId:room,activatedAt:now-2000});
  const direct={...record,eventId:"direct",fingerprint:"direct-fingerprint",activationId,ownRecipients:[],recipients:[revised.recipients[1]],expiresAt:record.createdAt+2592000000};
  const options={generation,mode:"direct",policy:directPolicy,activationId,record:direct,key:"direct-event"};
  assert.equal((await call("send","direct-no-policy",options))[0],0);
  await redis(["SET","policy:message",directPolicy,"EX",60]);
  assert.equal((await call("send","direct-expiring-policy",options))[0],0);
  await redis(["SET","policy:message",directPolicy]);
  assert.equal((await call("send","direct-wrong-policy",{...options,policy:directPolicy+" "}))[0],0);
  assert.equal((await call("send","direct-wrong-id",{...options,activationId:"d".repeat(32)}))[0],0);
  assert.equal((await call("send","direct-before-cutover",{...options,record:{...direct,createdAt:now-3000,expiresAt:now-3000+2592000000}}))[0],0);
  assert.equal((await call("send","direct-correct",options))[0],1);
  assert.equal((await call("history","direct-history",{...options,actor:"bob",device:other}))[1].events[0].activationId,activationId);
  assert.equal((await call("history","experimental-after-cutover",{generation,actor:"bob",device:other}))[0],0);
  await redis(["SET","policy:message","unknown-reservation"]);
  assert.equal((await call("history","direct-replaced-policy",{...options,actor:"bob",device:other}))[0],0);
});


test("E2EE consent requires both distinct participants and exact rosters, expires, and never activates the plaintext latch",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/lib/e2ee/consent-store.ts","consentAtomic");
  const a={deviceId:"alice-device",ed25519:"sign-a",curve25519:"curve-a",revokedAt:null};
  const b={deviceId:"bob-device",ed25519:"sign-b",curve25519:"curve-b",revokedAt:null};
  const now=Date.now(),ttl=86400000,offer="offer-1";
  await redis(["SET","user:alice",JSON.stringify({id:"alice",auth:{sessionVersion:2}})]);
  await redis(["SET","user:bob",JSON.stringify({id:"bob",auth:{sessionVersion:3}})]);
  await redis(["HSET","registry:alice",a.deviceId,JSON.stringify(a)]);
  await redis(["HSET","registry:bob",b.deviceId,JSON.stringify(b)]);
  await redis(["SADD","friends:alice","bob"]);
  await redis(["SADD","friends:bob","alice"]);
  const pub=d=>({deviceId:d.deviceId,ed25519:d.ed25519,curve25519:d.curve25519});
  let currentGeneration="";
  async function call(action,nonce,actor="alice",id=offer,time=now,generation=currentGeneration,confirmations=[],revision=""){
    const peer=actor==="alice"?"bob":"alice",own=actor==="alice"?a:b,other=actor==="alice"?b:a;
    const keys=["user:"+actor,"user:"+peer,"registry:"+actor,"registry:"+peer,"friends:"+actor,"friends:"+peer,"nonce:"+nonce,"consent:fixture","policy:fixture","friendship:fixture","chat:a--b:messages","chat:b--a:messages","chat:a--b:outbox","chat:b--a:outbox","bundle:alice","bundle:bob","upload:watermark"];
    const args=[actor,peer,actor==="alice"?"2":"3",own.deviceId,own.ed25519,own.curve25519,action,String(time),id,JSON.stringify([pub(own)]),JSON.stringify([pub(other)]),String(ttl),JSON.stringify([{accountId:"alice",deviceId:a.deviceId,matrixUser:"@alice:test"},{accountId:"bob",deviceId:b.deviceId,matrixUser:"@bob:test"}]),generation,JSON.stringify(confirmations),"test-room",require("node:crypto").randomBytes(16).toString("hex"),"[]",revision];
    if(action==="initialize-friendship"){
      keys.push("test:retained");
      args.push("","","",require("node:crypto").randomBytes(32).toString("hex"));
    }
    const [status,body]=(await evalLua(script,keys,args)).split("\n");return [Number(status),JSON.parse(body)];
  }
  const init="initialize-friendship";
  await redis(["SET","policy:fixture","reserved"]);
  assert.equal((await call(init,"blocked"))[0],-4);
  await redis(["DEL","policy:fixture"]);
  for(const key of ["test:retained","consent:fixture"]){
    await redis(["SET",key,"retained"]);
    assert.equal((await call(init,"blocked-"+key))[0],-6);
    assert.equal(await redis(["GET",key]),"retained");
    await redis(["DEL",key]);
  }
  assert.equal(await redis(["EXISTS","friendship:fixture"]),"0");
  await redis(["ZADD","chat:a--b:messages","1","existing"]);
  const attempts=await Promise.all([call(init,"one"),call(init,"two","bob")]);
  assert.deepEqual(attempts.map(x=>x[0]).sort(),[0,1]);
  const created=attempts.find(x=>x[0]===1)[1];
  assert.match(created.generation,/^[a-f0-9]{64}$/);
  assert.equal(created.state,"none");
  assert.equal(created.encryptionActive,false);
  assert.equal((await call("propose","stale-legacy"))[0],0);
  assert.equal(await redis(["GET","friendship:fixture"]),created.generation);
  assert.equal(await redis(["TTL","friendship:fixture"]),"-1");
  assert.equal(await redis(["EXISTS","consent:fixture","policy:fixture"]),"0");
  assert.equal(await redis(["ZRANGE","chat:a--b:messages","0","-1"]),"existing");
  await redis(["DEL","friendship:fixture","chat:a--b:messages"]);
  assert.equal((await call("status","initial"))[1].state,"none");
  assert.equal((await call("propose","p1"))[1].state,"offered");
  assert.equal((await call("accept","self"))[0],-2);
  assert.equal((await call("accept","wrong","bob","other-offer"))[0],-2);
  assert.equal((await call("accept","accept","bob"))[1].state,"agreed");
  assert.equal((await call("accept","accept","bob"))[0],-1);
  const pending=(await call("status","agreed"))[1];
  assert.equal(pending.activationAllowed,false);
  assert.deepEqual(pending.readiness,{mutualConsent:true,signedSessionReadiness:false,publishedDeviceKeys:false,legacyHistoryEmpty:true,legacyOutboxEmpty:true,legacyUploadWindowClear:true});
  const bundle=(user,d)=>JSON.stringify({device_keys:{user_id:user,device_id:d.deviceId,keys:{["ed25519:"+d.deviceId]:d.ed25519,["curve25519:"+d.deviceId]:d.curve25519}}});
  await redis(["SET","bundle:alice",bundle("@alice:test",a)]);
  await redis(["SET","bundle:bob",bundle("@bob:test",{...b,curve25519:"wrong"})]);
  assert.equal((await call("status","wrong-bundle"))[1].readiness.publishedDeviceKeys,false);
  await redis(["SET","bundle:bob",bundle("@bob:test",b)]);
  const ready=(await call("status","published"))[1];
  assert.deepEqual(ready.readiness,{mutualConsent:true,signedSessionReadiness:false,publishedDeviceKeys:true,legacyHistoryEmpty:true,legacyOutboxEmpty:true,legacyUploadWindowClear:true});
  assert.equal(ready.activationAllowed,false);
  const agreed=JSON.parse(await redis(["GET","consent:fixture"]));
  const confirmation=(sender,recipient,recipientAuthVersion)=>({readinessEpoch:agreed.readinessEpoch,generation:currentGeneration,roomId:"test-room",sessionId:"session-"+sender.deviceId,senderDeviceId:sender.deviceId,recipientDeviceId:recipient.deviceId,sender:pub(sender),recipient:pub(recipient),recipientAuthVersion,signedAt:agreed.acceptedAt,expiresAt:agreed.acceptedAt+300000});
  const ab=confirmation(a,b,3),ba=confirmation(b,a,2);
  assert.equal((await call("attest","wrong-offer","alice","wrong",now,currentGeneration,[ab]))[0],-2);
  assert.equal((await call("attest","old-version","alice",offer,now,currentGeneration,[{...ab,recipientAuthVersion:1}]))[0],-3);
  assert.equal((await call("attest","pre-consent","alice",offer,now,currentGeneration,[{...ab,signedAt:agreed.acceptedAt-1}]))[0],-3);
  assert.equal((await call("attest","alice-evidence","alice",offer,now,currentGeneration,[ab]))[1].readiness.signedSessionReadiness,false);
  const complete=(await call("attest","bob-evidence","bob",offer,now,currentGeneration,[ba]))[1];
  assert.equal(complete.readiness.signedSessionReadiness,true);
  assert.equal(complete.activationAllowed,false);
  assert.equal(await redis(["EXISTS","policy:fixture"]),"0");
  const revision=complete.activationPreparation.revision;
  const approve=(nonce,actor,rev=revision)=>call("approve-preparation",nonce,actor,offer,Date.now(),currentGeneration,[],rev);
  assert.equal(complete.activationPreparation.eligible,true);
  assert.equal((await approve("wrong-revision","alice","f".repeat(32)))[0],-2);
  const first=(await approve("approve-a","alice"))[1];
  assert.equal(first.activationPreparation.approvedByMe,true);
  assert.equal(first.activationPreparation.bothApproved,false);
  assert.equal((await approve("approve-a-retry","alice"))[1].activationPreparation.bothApproved,false);
  const both=(await approve("approve-b","bob"))[1];
  assert.equal(both.activationPreparation.bothApproved,true);
  assert.equal(both.activationAllowed,false);
  assert.equal(both.encryptionActive,false);
  assert.equal(await redis(["EXISTS","policy:fixture"]),"0");
  const expiredApproval=JSON.parse(await redis(["GET","consent:fixture"]));
  expiredApproval.activationApprovals.proposer.expiresAt=Date.now()-1;
  await redis(["SET","consent:fixture",JSON.stringify(expiredApproval),"KEEPTTL"]);
  assert.equal((await call("status","expired-approval"))[1].activationPreparation.bothApproved,false);
  await redis(["ZADD","chat:b--a:messages","1","late legacy message"]);
  assert.equal((await approve("blocked-approval","alice"))[0],-5);
  assert.equal(await redis(["ZCARD","chat:b--a:messages"]),"1");
  await redis(["ZREM","chat:b--a:messages","late legacy message"]);
  assert.equal((await approve("old-approval","alice"))[0],-2);
  const newRevision=(await call("status","new-revision"))[1].activationPreparation.revision;
  assert.equal((await approve("renewed-approval","alice",newRevision))[1].activationPreparation.approvedByMe,true);
  const updated=(await call("attest","replacement-evidence","alice",offer,now,currentGeneration,[ab]))[1];
  assert.equal(updated.activationPreparation.approvedByMe,false);
  assert.notEqual(updated.activationPreparation.revision,newRevision);
  const invalidated=(await call("invalidate","rotate","bob"))[1];
  assert.equal(invalidated.state,"agreed");
  assert.equal(invalidated.readiness.mutualConsent,true);
  assert.equal(invalidated.readiness.signedSessionReadiness,false);
  assert.notEqual(invalidated.readinessEpoch,agreed.readinessEpoch);
  assert.equal((await call("attest","replay-after-rotate","alice",offer,now,currentGeneration,[ab]))[0],-3);
  assert.equal((await call("attest","fresh-a","alice",offer,now,currentGeneration,[{...ab,readinessEpoch:invalidated.readinessEpoch}]))[1].readiness.signedSessionReadiness,false);
  assert.equal((await call("attest","fresh-b","bob",offer,now,currentGeneration,[{...ba,readinessEpoch:invalidated.readinessEpoch}]))[1].readiness.signedSessionReadiness,true);
  assert.equal((await call("readiness-context","read-context"))[1].readinessEpoch,invalidated.readinessEpoch);
  assert.equal(await redis(["EXISTS","policy:fixture"]),"0");
  const stored=JSON.parse(await redis(["GET","consent:fixture"]));
  stored.attestations.alice[a.deviceId][0].expiresAt=Date.now()-1;
  await redis(["SET","consent:fixture",JSON.stringify(stored),"KEEPTTL"]);
  assert.equal((await call("status","expired-evidence"))[1].readiness.signedSessionReadiness,false);
  await redis(["SET","upload:watermark",String(Date.now()+3600000)]);
  assert.equal((await call("status","upload-window"))[1].readiness.legacyUploadWindowClear,false);
  await redis(["SET","upload:watermark","bad"]);
  assert.equal((await call("status","invalid-window"))[1].readiness.legacyUploadWindowClear,false);
  await redis(["SET","upload:watermark","1"]);
  assert.equal((await call("status","expired-window"))[1].readiness.legacyUploadWindowClear,true);
  // Once any legacy upload token was issued, expiration of the watermark is
  // insufficient to establish provider quiescence; durable evidence wins.
  await redis(["SET","upload:watermark:issued","1"]);
  const stillPending=(await call("status","issued-token"))[1];
  assert.equal(stillPending.readiness.legacyUploadWindowClear,false);
  assert.equal(stillPending.activationAllowed,false);
  assert.equal(stillPending.encryptionActive,false);
  assert.equal(await redis(["GET","upload:watermark:issued"]),"1");
  // A future audited reconciliation is necessary to remove this marker.
  // Neither status nor acceptance may remove or expire it.
  assert.equal((await call("accept","issued-accept","bob"))[1].readiness.legacyUploadWindowClear,false);
  assert.equal(await redis(["TTL","upload:watermark:issued"]),"-1");
  await redis(["ZADD","chat:b--a:messages","1","legacy fixture"]);
  await redis(["ZADD","chat:a--b:outbox","1","pending fixture"]);
  const blocked=(await call("status","legacy-data","bob"))[1];
  assert.equal(blocked.readiness.legacyHistoryEmpty,false);
  assert.equal(blocked.readiness.legacyOutboxEmpty,false);
  assert.equal(blocked.activationAllowed,false);
  assert.equal(await redis(["ZCARD","chat:b--a:messages"]),"1");
  assert.equal(await redis(["ZCARD","chat:a--b:outbox"]),"1");
  assert.equal(await redis(["EXISTS","policy:fixture"]),"0");
  currentGeneration="a".repeat(64);
  await redis(["SET","friendship:fixture",currentGeneration]);
  const oldConsent=await redis(["GET","consent:fixture"]);
  for(const action of ["status","propose","accept","cancel"]){
    const nonce="old-epoch-"+action;
    assert.equal((await call(action,nonce,"bob",offer,now,""))[0],0);
    assert.equal(await redis(["EXISTS","nonce:"+nonce]),"0");
    assert.equal(await redis(["GET","consent:fixture"]),oldConsent);
  }
  const newStatus=(await call("status","new-friendship"))[1];
  assert.equal(newStatus.state,"none");
  assert.equal(newStatus.generation,currentGeneration);
  assert.equal((await call("accept","old-offer","bob"))[0],-2);
  assert.equal((await call("propose","renewed"))[1].state,"offered");
  assert.equal((await call("cancel","withdraw","bob"))[1].state,"none");
  assert.equal((await call("propose","p2"))[1].state,"offered");
  // Pre-v2 approvals do not have a generation-bound signature and must be invalidated.
  const oldVersion=JSON.parse(await redis(["GET","consent:fixture"]));
  delete oldVersion.protocolVersion;
  await redis(["SET","consent:fixture",JSON.stringify(oldVersion),"KEEPTTL"]);
  assert.equal((await call("status","unbound-old-version"))[1].state,"none");
  assert.equal((await call("propose","v2-proposal"))[1].state,"offered");
  await redis(["HSET","registry:bob","new-device",JSON.stringify({deviceId:"new-device",ed25519:"new-sign",curve25519:"new-curve",revokedAt:null})]);
  assert.equal((await call("status","roster-change"))[1].state,"none");
  assert.equal((await call("propose","partial"))[0],-3);
  await redis(["HDEL","registry:bob","new-device"]);
  assert.equal((await call("propose","p3"))[1].state,"offered");
  assert.equal((await call("status","future","alice",offer,Date.now()+120000))[0],0);
  assert.equal((await call("status","stale","alice",offer,Date.now()-120000))[0],0);
  assert.equal(await redis(["EXISTS","nonce:future"]),"0");
  assert.equal(await redis(["EXISTS","nonce:stale"]),"0");
  assert.equal((await call("status","still-valid"))[1].state,"offered");
  const expired=JSON.parse(await redis(["GET","consent:fixture"]));
  expired.expiresAt=Date.now()-120000;
  await redis(["SET","consent:fixture",JSON.stringify(expired),"PX",String(ttl)]);
  assert.equal((await call("status","expired"))[1].state,"none");
  assert.equal(await redis(["EXISTS","consent:fixture"]),"0");
  await redis(["SET","policy:fixture","reserved"]);
  assert.equal((await call("propose","reserved"))[0],-4);
  assert.equal((await call("status","reserved-status"))[1].plaintextBlocked,true);
  assert.equal(await redis(["GET","policy:fixture"]),"reserved");
  await redis(["SREM","friends:alice","bob"]);
  assert.equal((await call("status","removed"))[0],0);
});


test("friend acceptance consumes a request and rotates the friendship generation exactly once",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/app/api/friends/accept/route.ts","atomicAcceptFriendship");
  const keys=["friends:alice","friends:bob","incoming:alice","generation","user:alice","user:bob"];
  await redis(["SET","user:alice",JSON.stringify({id:"alice"})]);
  await redis(["SET","user:bob",JSON.stringify({id:"bob"})]);
  await redis(["SADD","incoming:alice","bob"]);
  const attempts=await Promise.all([evalLua(script,keys,["alice","bob","first"]),evalLua(script,keys,["alice","bob","second"])]);
  assert.deepEqual(attempts.sort(),["0","1"]);
  const first=await redis(["GET","generation"]);
  assert.ok(["first","second"].includes(first));
  assert.equal(await redis(["SISMEMBER","friends:alice","bob"]),"1");
  assert.equal(await redis(["SISMEMBER","friends:bob","alice"]),"1");
  assert.equal(await redis(["SISMEMBER","incoming:alice","bob"]),"0");
  await redis(["SREM","friends:alice","bob"]);
  await redis(["SREM","friends:bob","alice"]);
  await redis(["SADD","incoming:alice","bob"]);
  assert.equal(await evalLua(script,keys,["alice","bob","third"]),"1");
  assert.equal(await redis(["GET","generation"]),"third");
  assert.equal(await redis(["TTL","generation"]),"-1");
});


test("SAS inbox is pair scoped, nonce protected, idempotent and invalidated by friendship generation",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/lib/e2ee/sas-store.ts","sasAtomic");
  const a={deviceId:"alice-device",ed25519:"a-ed",curve25519:"a-curve",revokedAt:null};
  const b={deviceId:"bob-device",ed25519:"b-ed",curve25519:"b-curve",revokedAt:null};
  await redis(["SET","user:alice",JSON.stringify({id:"alice",auth:{sessionVersion:2}})]);
  await redis(["SET","user:bob",JSON.stringify({id:"bob",auth:{sessionVersion:3}})]);
  await redis(["HSET","registry:alice",a.deviceId,JSON.stringify(a)]);
  await redis(["HSET","registry:bob",b.deviceId,JSON.stringify(b)]);
  await redis(["SADD","friends:alice","bob"]);
  await redis(["SADD","friends:bob","alice"]);
  const now=Date.now(),flow="flow1";
  let currentGeneration="";
  async function call(action,nonce,actor="alice",id="one",type="request",tx=flow,time=now,fingerprint="fingerprint-one",generation=currentGeneration){
    const peer=actor==="alice"?"bob":"alice",own=actor==="alice"?a:b,other=actor==="alice"?b:a;
    const keys=["user:"+actor,"user:"+peer,"registry:"+actor,"registry:"+peer,"friends:"+actor,"friends:"+peer,"nonce:"+nonce,"sas:fixture","generation","sas:used:"+tx];
    const record={flowId:tx,eventId:id,senderAccountId:actor,senderDeviceId:own.deviceId,recipientAccountId:peer,recipientDeviceId:other.deviceId,generation,proof:{timestamp:time},fingerprint,event:{type:"m.key.verification."+type,content:{transaction_id:tx,from_device:own.deviceId,timestamp:now}}};
    const [status,body]=(await evalLua(script,keys,[actor,peer,actor==="alice"?"2":"3",own.deviceId,own.ed25519,own.curve25519,other.deviceId,other.ed25519,other.curve25519,action,String(time),tx,id,JSON.stringify(record),"600000",generation])).split("\n");
    return [Number(status),JSON.parse(body)];
  }
  assert.equal((await call("send","wrong-start","alice","one","start"))[0],-3);
  assert.equal((await call("send","first"))[1].state,"pending");
  assert.equal((await call("send","first"))[0],-1);
  assert.equal((await call("send","retry"))[1].state,"pending");
  assert.equal((await call("send","conflict","alice","one","request",flow,now,"other"))[0],-2);
  assert.equal((await call("send","other-flow","alice","two","request","flow2"))[0],-2);
  assert.equal((await call("pull","sender"))[1].active,true);
  const incoming=(await call("pull","recipient","bob"))[1];
  assert.equal(incoming.events.length,1);
  assert.equal(incoming.events[0].senderAccountId,"alice");
  assert.equal((await call("ack","wrong-recipient"))[0],-3);
  assert.equal((await call("ack","right-recipient","bob"))[1].state,"acknowledged");
  assert.equal((await call("send","ack-retry"))[1].state,"acknowledged");
  assert.equal((await call("send","ready","bob","two","ready"))[1].state,"pending");
  assert.equal((await call("pull","reverse"))[1].events[0].senderAccountId,"bob");
  currentGeneration="a".repeat(64);
  await redis(["SET","generation",currentGeneration]);
  const priorFlow=await redis(["GET","sas:fixture"]);
  for(const action of ["send","pull","ack"]){
    const nonce="old-generation-"+action;
    assert.equal((await call(action,nonce,"alice","one","request",flow,now,"fingerprint-one",""))[0],0);
    assert.equal(await redis(["EXISTS","nonce:"+nonce]),"0");
    assert.equal(await redis(["GET","sas:fixture"]),priorFlow);
  }
  for(const time of [Date.now()-120000,Date.now()+120000]){
    const nonce="stale-clock-"+time;
    assert.equal((await call("pull",nonce,"alice","one","request",flow,time))[0],0);
    assert.equal(await redis(["EXISTS","nonce:"+nonce]),"0");
    assert.equal(await redis(["GET","sas:fixture"]),priorFlow);
  }
  assert.equal((await call("pull","generation-changed"))[1].active,false);
  assert.equal((await call("send","stale-ready","bob","three","ready"))[0],-3);
  assert.equal((await call("send","recreate-invalidated","alice","one","request",flow))[0],-2);
  assert.equal((await call("send","fresh","alice","new","request","flow2"))[1].state,"pending");
  assert.equal((await call("send","early-done","bob","bad","done","flow2"))[0],-2);
  const fetchedBeforeCancel=(await call("pull","before-cancel","bob","new","request","flow2"))[1];
  assert.equal(fetchedBeforeCancel.events[0].eventId,"new");
  assert.equal((await call("send","cancel","alice","cancel-id","cancel","flow2"))[1].state,"pending");
  assert.equal((await call("ack","superseded-ack","bob","new","request","flow2"))[0],-2,"a fetched but cancelled packet must never acknowledge successfully");
  assert.equal((await call("send","superseded-retry","alice","new","request","flow2"))[0],-2,"discarded payload must not be reported delivered");
  assert.equal((await call("send","late-mac","bob","mac-id","mac","flow2"))[0],-2);
  assert.equal((await call("send","blocked-new","alice","new3","request","flow3"))[0],-2);
  const cancelled=(await call("pull","receive-cancel","bob","new","request","flow2"))[1];
  assert.equal(cancelled.events.length,1);
  assert.equal(cancelled.events[0].event.type,"m.key.verification.cancel");
  assert.equal((await call("ack","cancel-ack","bob","cancel-id","cancel","flow2"))[1].state,"acknowledged");
  assert.equal((await call("send","cancel-retry","alice","cancel-id","cancel","flow2"))[1].state,"acknowledged");
  assert.equal((await call("pull","new-controller","alice","new","request",""))[1].active,false);
  assert.equal((await call("pull","old-controller","alice","new","request","flow2"))[1].active,true);
  assert.equal((await call("send","fresh-after-cancel","alice","new3","request","flow3"))[1].state,"pending");
  assert.equal((await call("pull","old-flow","bob","new","request","flow2"))[0],-3);
  assert.equal((await call("send","mac-a","alice","mac-a","mac","flow3"))[1].state,"pending");
  assert.equal((await call("send","mac-b","bob","mac-b","mac","flow3"))[1].state,"pending");
  assert.equal((await call("send","done-a","alice","done-a","done","flow3"))[1].state,"pending");
  assert.equal((await call("send","duplicate-done-a","alice","done-a2","done","flow3"))[0],-2);
  assert.equal((await call("send","done-b","bob","done-b","done","flow3"))[1].state,"pending");
  assert.equal((await call("send","late-cancel","alice","late","cancel","flow3"))[0],-2);
  for(const [actor,id] of [["bob","new3"],["bob","mac-a"],["alice","mac-b"],["bob","done-a"],["alice","done-b"]]){
    assert.equal((await call("ack","drain-"+id,actor,id,"done","flow3"))[1].state,"acknowledged");
  }
  assert.equal((await call("send","reopen-old","alice","new","request","flow2"))[0],-2);
  assert.equal((await call("send","after-complete","bob","new4","request","flow4"))[1].state,"pending");
  const expiredFlow=JSON.parse(await redis(["GET","sas:fixture"]));
  expiredFlow.expiresAt=Date.now()-1;
  await redis(["SET","sas:fixture",JSON.stringify(expiredFlow),"KEEPTTL"]);
  assert.equal((await call("pull","expired","bob","new","request","flow4"))[1].active,false);
  assert.equal((await call("send","new-auth-flow","alice","new5","request","flow5"))[1].state,"pending");
  await redis(["SET","user:bob",JSON.stringify({id:"bob",auth:{sessionVersion:4}})]);
  assert.equal((await call("pull","old-auth-bob","bob","new","request","flow5"))[0],0);
  assert.equal((await call("pull","peer-auth-changed","alice","new","request","flow5"))[1].active,false);
  assert.equal((await call("send","old-auth-flow-replay","alice","new5","request","flow5"))[0],-2);
  await redis(["SET","user:bob",JSON.stringify({id:"bob",auth:{sessionVersion:3}})]);
  assert.equal((await call("send","real-expiry-flow","alice","new6","request","flow6"))[1].state,"pending");
  const flowTtl=Number(await redis(["PTTL","sas:fixture"]));
  const tombstoneTtl=Number(await redis(["PTTL","sas:used:flow6"]));
  assert.ok(flowTtl>0&&flowTtl<=600000);
  assert.ok(tombstoneTtl>flowTtl&&tombstoneTtl<=1200000);
  // Accelerate actual Redis expiration without changing application code.
  await redis(["PEXPIRE","sas:fixture","1"]);
  for(let i=0;i<50&&Number(await redis(["EXISTS","sas:fixture"]))===1;i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(Number(await redis(["EXISTS","sas:fixture"])),0);
  assert.equal((await call("pull","actual-expiry","bob","new","request","flow6"))[1].active,false);
  assert.equal((await call("send","actual-expiry-replay","alice","new6","request","flow6"))[0],-2);
  await redis(["SREM","friends:alice","bob"]);
  assert.equal((await call("pull","removed"))[0],0);
});


test("Redis reserved group blocks alternate plaintext writers before any changes",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const feature=lua("src/app/api/group/[groupId]/features/route.ts","atomicFeatureUpdate");
  const pin=lua("src/app/api/group/[groupId]/pin/route.ts","atomicPinUpdate");
  const add=lua("src/lib/group-atomic-commit.ts","atomicGroupMemberAdd");
  const group="group:g1",members="group:g1:members",messages="chat:group--g1:messages",policy="policy:g1",features="group:g1:features",expiry="chat:expiring";
  const raw=JSON.stringify({id:"g1",memberIds:["owner"]});
  const message=JSON.stringify({id:"m1",senderId:"owner",timestamp:100,text:"fixture"});
  await redis(["SET",group,raw]);await redis(["SET",policy,"reserved"]);await redis(["ZADD",messages,"100",message]);
  assert.equal(JSON.parse(await evalLua(feature,[features,messages,expiry,policy,group],["owner","announce","{}",message,raw,messages])).error,"PLAINTEXT_POLICY_BLOCKED");
  assert.equal(JSON.parse(await evalLua(pin,[messages,policy,group],["m1","true","100","owner",raw])).error,"PLAINTEXT_POLICY_BLOCKED");
  assert.equal(await evalLua(add,[group,members,messages,policy,group,"user:member:groups"],[raw,"addMembers",raw,"owner","g1",'["member"]',message,"false","","","",""]),"-1");
  assert.equal(await redis(["GET",group]),raw);
  assert.equal(await redis(["ZRANGE",messages,"0","-1"]),message);
  assert.equal(await redis(["EXISTS",features]),"0");
  assert.equal(await redis(["EXISTS",expiry]),"0");
  assert.equal(await redis(["SISMEMBER",members,"member"]),"0");
});


test("Redis community mutation and creation reject a reserved linked group before changing indexes",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const mutate=lua("src/app/api/community/[communityId]/route.ts","atomicCommunityMutation");
  const create=lua("src/app/api/community/route.ts","atomicCreateCommunity");
  const groupCreate=lua("src/app/api/community/[communityId]/groups/route.ts","createCommunityGroup");
  const c="community:c1",g="group:g1",policy="policy:g1";
  const before=JSON.stringify({id:"c1",groupIds:["g1"],memberIds:["owner"]});
  const group=JSON.stringify({id:"g1",communityId:"c1"});
  await redis(["SET",c,before]);await redis(["SET",g,group]);await redis(["SET",policy,"reserved"]);
  assert.equal(await evalLua(mutate,[c,g,policy],[before,"__DELETE__",JSON.stringify([{type:"casSet",keyIndex:2,expected:group,value:'{"id":"g1"}'}]),"1"]),"-1");
  assert.equal(await redis(["GET",c]),before);assert.equal(await redis(["GET",g]),group);
  assert.equal(await evalLua(create,["community:c2","communities",g,"user:owner:communities",policy],['{"id":"c2"}',JSON.stringify([group]),JSON.stringify([group]),'["owner"]']),"-1");
  assert.equal(await redis(["EXISTS","community:c2"]),"0");
  assert.equal(await evalLua(groupCreate,[c,"group:g2","groups","group:g2:members","user:owner:groups","user:owner:communities","retired:g2","history:g2","outbox:g2","archive:g2","features:g2",policy,"policy:g2"],[before,before,'{"id":"g2"}','["owner"]',"g2","c1","2"]),"-1");
  assert.equal(await redis(["EXISTS","group:g2"]),"0");
  assert.equal(await redis(["GET",c]),before);
  assert.equal(await redis(["SCARD","communities"]),"0");
});

test("Redis standalone creation rejects retired identities and corrupt indexes before writing",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/app/api/group/create/route.ts","atomicCreateGroup");
  const keys=["group:g1","group:g1:members","groups","policy:g1","retired:g1","history:g1","outbox:g1","archive:g1","features:g1","user:owner:groups","user:member:groups"];
  const raw=JSON.stringify({id:"g1",membershipGeneration:1,memberIds:["owner","member"]});
  const args=[raw,'["owner","member"]',"g1"];
  await redis(["SET",keys[4],"retired-v1"]);
  assert.equal(await evalLua(script,keys,args),"0");
  assert.equal(await redis(["EXISTS",keys[0]]),"0");
  await redis(["DEL",keys[4]]);
  await redis(["SET",keys[10],"wrong-type"]);
  assert.equal(await evalLua(script,keys,args),"0");
  assert.equal(await redis(["EXISTS",keys[0]]),"0");
  assert.equal(await redis(["SCARD",keys[2]]),"0");
  await redis(["DEL",keys[10]]);
  assert.equal(await evalLua(script,keys,args),"1");
  assert.equal(await redis(["GET",keys[0]]),raw);
  assert.equal(await redis(["SCARD",keys[1]]),"2");
  assert.equal(await evalLua(script,keys,args),"0");
});


test("Redis legacy upload watermark is monotonic and serialized with policy and reciprocal access",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/app/api/upload/route.ts","atomicReserveLegacyUpload");
  const keys=["policy","watermark","friends:a","friends:b","generation","user:a","user:b"];
  const args=["a","direct","b","g1",""];
  const call=async()=>Number(await evalLua(script,keys,args));
  await redis(["SET","user:a",'{"id":"a"}']);await redis(["SET","user:b",'{"id":"b"}']);
  await redis(["SET","generation","g1"]);await redis(["SADD","friends:a","b"]);
  assert.equal(await call(),-3);
  await redis(["SADD","friends:b","a"]);await redis(["SET","policy","reserved"]);
  assert.equal(await call(),-1);assert.equal(await redis(["EXISTS","watermark"]),"0");
  await redis(["DEL","policy"]);
  const until=await call();assert.ok(until>Date.now());assert.equal(Number(await redis(["GET","watermark"])),until);
  assert.equal(await redis(["TTL","watermark"]),"-1");
  assert.equal(await redis(["GET","watermark:issued"]),"1");
  assert.equal(await redis(["TTL","watermark:issued"]),"-1");
  await redis(["SET","watermark","1"]);
  assert.equal(await redis(["GET","watermark:issued"]),"1");
  const future=Date.now()+7200000;await redis(["SET","watermark",String(future)]);
  assert.ok(await call()>Date.now());assert.equal(Number(await redis(["GET","watermark"])),future);
  await redis(["SET","generation","g2"]);assert.equal(await call(),-3);
  assert.equal(Number(await redis(["GET","watermark"])),future);
});


test("same-account key distribution returns the whole published directory and consumes only sibling keys",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/lib/e2ee/distribution-store.ts","distributeKeysAtomic");
  const a={deviceId:"current-device",ed25519:"sign-a",curve25519:"curve-a",revokedAt:null},b={deviceId:"sibling-device",ed25519:"sign-b",curve25519:"curve-b",revokedAt:null};
  const bundle=d=>({device_keys:{device_id:d.deviceId,keys:{["ed25519:"+d.deviceId]:d.ed25519,["curve25519:"+d.deviceId]:d.curve25519}},one_time_keys:{"signed_curve25519:a":{key:"fixture"}}});
  await redis(["SET","user:alice",JSON.stringify({id:"alice",auth:{sessionVersion:2}})]);
  for(const d of [a,b]){
    await redis(["HSET","registry:alice",d.deviceId,JSON.stringify(d)]);
    await redis(["SET","bundle:"+d.deviceId,JSON.stringify(bundle(d))]);
  }
  const base=["user:alice","user:alice","registry:alice","registry:alice","friends:alice","friends:alice"];
  const call=async(action,nonce,ids,generation="")=>(await evalLua(script,[...base,"nonce:"+nonce,...ids.map(id=>"bundle:"+id),...(action==="claim"?["claimed:"+ids[0],"refill:"+ids[0]]:[]),"generation"],["alice","alice","2",a.deviceId,a.ed25519,a.curve25519,action,...ids,String(Date.now()),generation])).split("\n");
  const query=await call("query","directory",[a.deviceId,b.deviceId]);
  assert.equal(query[0],"1");
  assert.deepEqual(JSON.parse(query[1]),{[a.deviceId]:bundle(a).device_keys,[b.deviceId]:bundle(b).device_keys});
  assert.equal((await call("claim","self",[a.deviceId]))[0],"0");
  assert.equal(await redis(["EXISTS","nonce:self"]),"0");
  assert.equal(await redis(["HLEN","claimed:"+a.deviceId]),"0");
  assert.equal((await call("claim","epoch",[b.deviceId],"a".repeat(64)))[0],"0");
  assert.equal(await redis(["EXISTS","nonce:epoch"]),"0");
  assert.equal((await call("claim","sibling",[b.deviceId]))[0],"1");
  assert.deepEqual(JSON.parse((await call("claim","retry",[b.deviceId]))[1]),{});
  await redis(["HSET","registry:alice",b.deviceId,JSON.stringify({...b,revokedAt:Date.now()})]);
  assert.deepEqual(JSON.parse((await call("query","revoked",[a.deviceId,b.deviceId]))[1]),{[a.deviceId]:bundle(a).device_keys});
});


test("sibling device transport isolates recipient inboxes, denies self delivery and preserves terminal outcomes",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/lib/e2ee/device-event-store.ts","deviceEventAtomic");
  const a={deviceId:"current-device",ed25519:"a-ed",curve25519:"a-curve",revokedAt:null},b={deviceId:"sibling-device",ed25519:"b-ed",curve25519:"b-curve",revokedAt:null},c={deviceId:"third-device",ed25519:"c-ed",curve25519:"c-curve",revokedAt:null};
  const now=Date.now();
  await redis(["SET","user:alice",JSON.stringify({id:"alice",auth:{sessionVersion:2}})]);
  for(const d of [a,b,c])await redis(["HSET","registry:alice",d.deviceId,JSON.stringify(d)]);
  const record={eventId:"fixture-event",senderAccountId:"alice",senderDeviceId:a.deviceId,recipientAccountId:"alice",recipientDeviceId:b.deviceId,state:"pending",generation:"",expiresAt:now+604800000,fingerprint:"fixture-fingerprint",envelope:{senderKey:a.curve25519,recipientKey:b.curve25519,body:"ciphertext"},proof:{createdAt:now,timestamp:now}};
  async function call(action,nonce,own,other,generation="",fingerprint=""){
    const recipient=action==="send"?other:own;
    const keys=["user:alice","user:alice","registry:alice","registry:alice","friends:alice","friends:alice","nonce:"+nonce,"inbox:"+recipient.deviceId,"generation"];
    const args=["alice","alice","2",own.deviceId,own.ed25519,own.curve25519,other.deviceId,other.ed25519,other.curve25519,action,String(now),"event:1",JSON.stringify(record),generation,fingerprint];
    const [status,body]=(await evalLua(script,keys,args)).split("\n");
    return [Number(status),JSON.parse(body)];
  }
  assert.equal((await call("send","self",a,a))[0],0);
  assert.equal((await call("send","epoch",a,b,"b".repeat(64)))[0],0);
  assert.equal(await redis(["EXISTS","nonce:self"]),"0");
  assert.equal(await redis(["EXISTS","nonce:epoch"]),"0");
  assert.deepEqual(await call("send","send",a,b),[1,{state:"pending"}]);
  assert.equal((await call("pull","receive",b,a))[1].events[0].senderDeviceId,a.deviceId);
  assert.deepEqual((await call("pull","wrong-inbox",c,a))[1].events,{});
  assert.equal((await call("ack","wrong-sender",b,c))[0],0);
  assert.deepEqual(await call("discard","discard",b,a,"",record.fingerprint),[1,{state:"discarded"}]);
  assert.equal((await call("ack","false-ack",b,a))[0],-2);
  assert.deepEqual(await call("send","retry",a,b),[1,{state:"discarded"}]);
  await redis(["HSET","registry:alice",b.deviceId,JSON.stringify({...b,revokedAt:now})]);
  assert.equal((await call("pull","revoked",b,a))[0],0);
});


test("scoped sibling room-key transport enforces conversation friendship and isolates scope",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/lib/e2ee/device-event-store.ts","deviceEventAtomic");
  const a={deviceId:"current-device",ed25519:"a-ed",curve25519:"a-curve",revokedAt:null},b={deviceId:"sibling-device",ed25519:"b-ed",curve25519:"b-curve",revokedAt:null};
  const now=Date.now(),generation="a".repeat(64);
  await redis(["SET","user:alice",JSON.stringify({id:"alice",auth:{sessionVersion:2}})]);
  await redis(["SET","user:bob",JSON.stringify({id:"bob"})]);
  await redis(["SET","generation",generation]);
  for(const d of [a,b])await redis(["HSET","registry:alice",d.deviceId,JSON.stringify(d)]);
  const record={eventId:"fixture-event",senderAccountId:"alice",senderDeviceId:a.deviceId,recipientAccountId:"alice",recipientDeviceId:b.deviceId,state:"pending",generation,conversationAccountId:"bob",expiresAt:now+604800000,fingerprint:"fixture-fingerprint",envelope:{senderKey:a.curve25519,recipientKey:b.curve25519,body:"ciphertext"},proof:{createdAt:now,timestamp:now}};
  async function call(action,nonce,own,other,scope="bob",epoch=generation){
    const keys=["user:alice","user:alice","registry:alice","registry:alice","friends:alice","friends:alice","nonce:"+nonce,"inbox:b","generation",...(scope?["user:"+scope,"friends:alice","friends:"+scope]:[])];
    const args=["alice","alice","2",own.deviceId,own.ed25519,own.curve25519,other.deviceId,other.ed25519,other.curve25519,action,String(now),"event:1",JSON.stringify(record),epoch,"",scope];
    const [status,body]=(await evalLua(script,keys,args)).split("\n");
    return [Number(status),JSON.parse(body)];
  }
  assert.equal((await call("send","denied",a,b))[0],0);
  await redis(["SADD","friends:alice","bob"]);
  await redis(["SADD","friends:bob","alice"]);
  assert.equal((await call("send","stale",a,b,"bob",""))[0],0);
  assert.equal(await redis(["EXISTS","nonce:stale"]),"0");
  assert.deepEqual(await call("send","send",a,b),[1,{state:"pending"}]);
  assert.deepEqual((await call("pull","diagnostic",b,a,"",""))[1].events,{});
  assert.equal((await call("ack","unscoped-ack",b,a,"",""))[0],0);
  assert.equal((await call("pull","scoped",b,a))[1].events[0].conversationAccountId,"bob");
  await redis(["SREM","friends:bob","alice"]);
  assert.equal((await call("ack","removed",b,a))[0],0);
});


test("consent readiness requires every sibling to attest to the same session with current auth version",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/lib/e2ee/consent-store.ts","consentAtomic");
  const a={deviceId:"alice-device",ed25519:"sign-a",curve25519:"curve-a",revokedAt:null},s={deviceId:"alice-sibling",ed25519:"sign-s",curve25519:"curve-s",revokedAt:null},b={deviceId:"bob-device",ed25519:"sign-b",curve25519:"curve-b",revokedAt:null};
  const pub=({deviceId,ed25519,curve25519})=>({deviceId,ed25519,curve25519});
  for(const [account,version,devices] of [["alice",2,[a,s]],["bob",3,[b]]]){
    await redis(["SET","user:"+account,JSON.stringify({id:account,auth:{sessionVersion:version}})]);
    for(const d of devices)await redis(["HSET","registry:"+account,d.deviceId,JSON.stringify(d)]);
  }
  await redis(["SADD","friends:alice","bob"]);await redis(["SADD","friends:bob","alice"]);
  const now=Date.now(),epoch="a".repeat(32),offer="offer";
  async function call(action,nonce,actor="alice",device=a,batch=[],siblings=[]){
    const peer=actor==="alice"?"bob":"alice",own=actor==="alice"?[a,s]:[b],others=actor==="alice"?[b]:[a,s];
    const keys=["user:"+actor,"user:"+peer,"registry:"+actor,"registry:"+peer,"friends:"+actor,"friends:"+peer,"nonce:"+nonce,"consent","policy","generation","legacy:a","legacy:b","outbox:a","outbox:b","upload"];
    const args=[actor,peer,actor==="alice"?"2":"3",device.deviceId,device.ed25519,device.curve25519,action,String(now),offer,JSON.stringify(own.map(pub)),JSON.stringify(others.map(pub)),"86400000","[]","",JSON.stringify(batch),"test-room",epoch,JSON.stringify(siblings)];
    const [status,body]=(await evalLua(script,keys,args)).split("\n");return [Number(status),JSON.parse(body)];
  }
  assert.equal((await call("propose","propose"))[0],1);
  assert.equal((await call("accept","accept","bob",b))[0],1);
  const agreed=JSON.parse(await redis(["GET","consent"]));
  const proof=(sender,recipient,recipientAuthVersion,sessionId="session-"+sender.deviceId)=>({readinessEpoch:epoch,generation:"",roomId:"test-room",sessionId,senderDeviceId:sender.deviceId,recipientDeviceId:recipient.deviceId,sender:pub(sender),recipient:pub(recipient),recipientAuthVersion,signedAt:agreed.acceptedAt,expiresAt:agreed.acceptedAt+300000});
  const ab=proof(a,b,3),as=proof(a,s,2),sb=proof(s,b,3),sa=proof(s,a,2);
  assert.equal((await call("attest","missing","alice",a,[ab]))[0],-3);
  assert.equal((await call("attest","wrong-session","alice",a,[ab],[{...as,sessionId:"wrong"}]))[0],-3);
  assert.equal((await call("attest","wrong-version","alice",a,[ab],[{...as,recipientAuthVersion:3}]))[0],-3);
  assert.equal((await call("attest","alice-a","alice",a,[ab],[as]))[1].readiness.signedSessionReadiness,false);
  assert.equal((await call("attest","alice-s","alice",s,[sb],[sa]))[1].readiness.signedSessionReadiness,false);
  const complete=(await call("attest","bob","bob",b,[proof(b,a,2),proof(b,s,2)]))[1];
  assert.equal(complete.readiness.signedSessionReadiness,true);
  assert.equal(complete.activationAllowed,false);
  const stored=JSON.parse(await redis(["GET","consent"]));
  delete stored.siblingAttestations;
  await redis(["SET","consent",JSON.stringify(stored),"KEEPTTL"]);
  assert.equal((await call("status","old-format"))[1].readiness.signedSessionReadiness,false);
});


test("direct preparation device events require current consent and never enter the test inbox",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/lib/e2ee/device-event-store.ts","deviceEventAtomic");
  const a={deviceId:"alice-device",ed25519:"a-ed",curve25519:"a-curve",revokedAt:null},b={deviceId:"bob-device",ed25519:"b-ed",curve25519:"b-curve",revokedAt:null},sibling={deviceId:"alice-sibling",ed25519:"s-ed",curve25519:"s-curve",revokedAt:null};
  const generation="a".repeat(64),preparation="b".repeat(32),now=Date.now();
  await redis(["SET","user:alice",JSON.stringify({id:"alice",auth:{sessionVersion:2}})]);
  await redis(["SET","user:bob",JSON.stringify({id:"bob",auth:{sessionVersion:3}})]);
  await redis(["SADD","friends:alice","bob"]);await redis(["SADD","friends:bob","alice"]);
  await redis(["SET","generation",generation]);
  for(const [account,d] of [["alice",a],["alice",sibling],["bob",b]])await redis(["HSET","registry:"+account,d.deviceId,JSON.stringify(d)]);
  const agreement={protocolVersion:2,state:"agreed",directPreparationId:preparation,friendshipGeneration:generation,proposedBy:"alice",proposedTo:"bob",proposerVersion:2,peerVersion:3,proposerRoster:[a,sibling],peerRoster:[b],expiresAt:now+600000};
  await redis(["SET","consent",JSON.stringify(agreement)]);
  async function call(action,nonce,{actor="alice",peer="bob",own=a,other=b,scope="",prep=preparation,recordPrep=prep,key="event:peer"}={}){
    const keys=["user:"+actor,"user:"+peer,"registry:"+actor,"registry:"+peer,"friends:"+actor,"friends:"+peer,"nonce:"+nonce,"inbox", "generation",...(scope?["user:"+scope,"friends:"+actor,"friends:"+scope]:[]),...(prep?["consent","policy","registry:"+(scope||peer)]:[])];
    const record={eventId:"event",senderAccountId:actor,senderDeviceId:own.deviceId,recipientAccountId:peer,recipientDeviceId:other.deviceId,state:"pending",generation,...(scope?{conversationAccountId:scope}:{}),...(recordPrep?{directPreparationId:recordPrep}:{}),expiresAt:now+604800000,fingerprint:"fixture",envelope:{senderKey:own.curve25519,recipientKey:other.curve25519,body:"ciphertext"},proof:{createdAt:now,timestamp:now}};
    const args=[actor,peer,actor==="alice"?"2":"3",own.deviceId,own.ed25519,own.curve25519,other.deviceId,other.ed25519,other.curve25519,action,String(now),key,JSON.stringify(record),generation,"fixture",scope,prep];
    const [status,body]=(await evalLua(script,keys,args)).split("\n");return [Number(status),JSON.parse(body)];
  }
  assert.equal((await call("send","wrong-id",{prep:"c".repeat(32)}))[0],0);
  assert.equal((await call("send","wrong-record",{recordPrep:"c".repeat(32)}))[0],0);
  assert.equal((await call("send","peer"))[0],1);
  assert.deepEqual((await call("pull","test-inbox",{actor:"bob",peer:"alice",own:b,other:a,prep:""}))[1].events,{});
  assert.equal((await call("pull","direct-inbox",{actor:"bob",peer:"alice",own:b,other:a}))[1].events[0].directPreparationId,preparation);
  assert.equal((await call("ack","unscoped-ack",{actor:"bob",peer:"alice",own:b,other:a,prep:""}))[0],0);
  assert.equal((await call("send","sibling",{peer:"alice",other:sibling,scope:"bob",key:"event:sibling"}))[0],1);
  assert.equal((await call("pull","sibling-pull",{peer:"alice",own:sibling,other:a,scope:"bob",key:"event:sibling"}))[1].events[0].directPreparationId,preparation);
  await redis(["SET","policy","reserved"]);
  assert.equal((await call("send","reserved"))[0],0);
  await redis(["DEL","policy"]);
  await redis(["SET","consent",JSON.stringify({...agreement,state:"offered"})]);
  assert.equal((await call("send","unagreed"))[0],0);
  await redis(["SET","consent",JSON.stringify(agreement)]);
  await redis(["HSET","registry:alice",sibling.deviceId,JSON.stringify({...sibling,revokedAt:now})]);
  assert.equal((await call("send","roster-changed"))[0],0);
  assert.equal(await redis(["EXISTS","nonce:roster-changed"]),"0");
});


test("direct preparation readiness cannot be satisfied by test-room evidence",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/lib/e2ee/consent-store.ts","consentAtomic");
  const a={deviceId:"alice-device",ed25519:"sign-a",curve25519:"curve-a",revokedAt:null},s={deviceId:"alice-sibling",ed25519:"sign-s",curve25519:"curve-s",revokedAt:null},b={deviceId:"bob-device",ed25519:"sign-b",curve25519:"curve-b",revokedAt:null};
  const pub=({deviceId,ed25519,curve25519})=>({deviceId,ed25519,curve25519});
  const index=[];
  for(const [account,version,devices] of [["alice",2,[a,s]],["bob",3,[b]]]){
    await redis(["SET","user:"+account,JSON.stringify({id:account,auth:{sessionVersion:version}})]);
    for(const d of devices){
      await redis(["HSET","registry:"+account,d.deviceId,JSON.stringify(d)]);
      index.push({accountId:account,deviceId:d.deviceId,matrixUser:"@"+account+":test"});
      await redis(["SET","bundle:"+d.deviceId,JSON.stringify({device_keys:{user_id:"@"+account+":test",device_id:d.deviceId,keys:{["ed25519:"+d.deviceId]:d.ed25519,["curve25519:"+d.deviceId]:d.curve25519}}})]);
    }
  }
  await redis(["SADD","friends:alice","bob"]);await redis(["SADD","friends:bob","alice"]);
  const generation="a".repeat(64),offer="offer",room="direct-room",testRoom="test-room";
  await redis(["SET","generation",generation]);
  async function call(action,nonce,actor="alice",device=a,batch=[],siblings=[],directId="",revision=""){
    const peer=actor==="alice"?"bob":"alice",own=actor==="alice"?[a,s]:[b],others=actor==="alice"?[b]:[a,s];
    const keys=["user:"+actor,"user:"+peer,"registry:"+actor,"registry:"+peer,"friends:"+actor,"friends:"+peer,"nonce:"+nonce,"consent","policy","generation","legacy:a","legacy:b","outbox:a","outbox:b",...index.map(d=>"bundle:"+d.deviceId),"upload"];
    const args=[actor,peer,actor==="alice"?"2":"3",device.deviceId,device.ed25519,device.curve25519,action,String(Date.now()),offer,JSON.stringify(own.map(pub)),JSON.stringify(others.map(pub)),"86400000",JSON.stringify(index),generation,JSON.stringify(batch),testRoom,require("node:crypto").randomBytes(16).toString("hex"),JSON.stringify(siblings),revision,directId,directId?room:""];
    const [status,body]=(await evalLua(script,keys,args)).split("\n");return [Number(status),JSON.parse(body)];
  }
  assert.equal((await call("propose","p"))[0],1);
  const accepted=(await call("accept","a","bob",b))[1];
  const candidate=accepted.directPreparationId,epoch=accepted.readinessEpoch;
  assert.match(candidate,/^[a-f0-9]{32}$/);
  assert.equal(accepted.directSessionReadiness,false);
  const proof=(sender,recipient,version,roomId=testRoom)=>({readinessEpoch:epoch,generation,roomId,sessionId:"session-"+sender.deviceId,senderDeviceId:sender.deviceId,recipientDeviceId:recipient.deviceId,sender:pub(sender),recipient:pub(recipient),recipientAuthVersion:version,signedAt:Date.now(),expiresAt:Date.now()+300000});
  assert.equal((await call("attest","test-a","alice",a,[proof(a,b,3)],[proof(a,s,2)]))[0],1);
  assert.equal((await call("attest","test-s","alice",s,[proof(s,b,3)],[proof(s,a,2)]))[0],1);
  const testComplete=(await call("attest","test-b","bob",b,[proof(b,a,2),proof(b,s,2)]))[1];
  assert.equal(testComplete.readiness.signedSessionReadiness,true);
  assert.equal(testComplete.directSessionReadiness,false);
  assert.equal(testComplete.activationPreparation.eligible,false);
  assert.equal((await call("attest","wrong-candidate","alice",a,[proof(a,b,3,room)],[proof(a,s,2,room)],"f".repeat(32)))[0],-2);
  assert.equal((await call("attest","wrong-room","alice",a,[proof(a,b,3)],[proof(a,s,2)],candidate))[0],-3);
  assert.equal((await call("attest","missing-sibling","alice",a,[proof(a,b,3,room)],[],candidate))[0],-3);
  assert.equal((await call("attest","direct-a","alice",a,[proof(a,b,3,room)],[proof(a,s,2,room)],candidate))[1].directSessionReadiness,false);
  assert.equal((await call("attest","direct-s","alice",s,[proof(s,b,3,room)],[proof(s,a,2,room)],candidate))[1].directSessionReadiness,false);
  const complete=(await call("attest","direct-b","bob",b,[proof(b,a,2,room),proof(b,s,2,room)],[],candidate))[1];
  assert.equal(complete.directSessionReadiness,true);
  assert.equal(complete.activationPreparation.eligible,true);
  assert.equal(complete.activationAllowed,false);
  const approved=(await call("approve-preparation","approve","alice",a,[],[],"",complete.activationPreparation.revision))[1];
  assert.equal(approved.activationPreparation.approvedByMe,true);
  const invalidated=(await call("invalidate","rotate","bob",b))[1];
  assert.equal(invalidated.directPreparationId,candidate);
  assert.equal(invalidated.directSessionReadiness,false);
  assert.equal(invalidated.activationPreparation.approvedByPeer,false);
  assert.equal(await redis(["EXISTS","policy"]),"0");
});


test("active direct key transport requires the exact permanent policy and current device authorization",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/lib/e2ee/device-event-store.ts","deviceEventAtomic");
  const a={deviceId:"alice-device",ed25519:"a-ed",curve25519:"a-curve",revokedAt:null},b={deviceId:"bob-device",ed25519:"b-ed",curve25519:"b-curve",revokedAt:null},s={deviceId:"alice-sibling",ed25519:"s-ed",curve25519:"s-curve",revokedAt:null};
  const now=Date.now(),generation="a".repeat(64),activation="b".repeat(32),roomId="!chatplus-direct-"+"c".repeat(64)+":chatplus.invalid";
  await redis(["SET","user:alice",JSON.stringify({id:"alice",auth:{sessionVersion:2}})]);
  await redis(["SET","user:bob",JSON.stringify({id:"bob",auth:{sessionVersion:3}})]);
  await redis(["SADD","friends:alice","bob"]);await redis(["SADD","friends:bob","alice"]);
  await redis(["SET","generation",generation]);
  for(const [account,d] of [["alice",a],["alice",s],["bob",b]])await redis(["HSET","registry:"+account,d.deviceId,JSON.stringify(d)]);
  const policy="chatplus-e2ee-direct-v2:"+JSON.stringify({version:1,mode:"encrypted-direct",participants:["alice","bob"],generation,activationId:activation,roomId,activatedAt:now-1000});
  async function call(action,nonce,{actor="alice",peer="bob",own=a,other=b,scope="",active=activation,prepared="",expected=policy,createdAt=now,key="event:peer"}={}){
    const keys=["user:"+actor,"user:"+peer,"registry:"+actor,"registry:"+peer,"friends:"+actor,"friends:"+peer,"nonce:"+nonce,"inbox","generation",...(scope?["user:"+scope,"friends:"+actor,"friends:"+scope]:[]),...(active?["policy"]:prepared?["consent","policy","registry:"+(scope||peer)]:[])];
    const record={eventId:"event",senderAccountId:actor,senderDeviceId:own.deviceId,recipientAccountId:peer,recipientDeviceId:other.deviceId,state:"pending",generation,...(scope?{conversationAccountId:scope}:{}),...(active?{directActivationId:active}:{}),...(prepared?{directPreparationId:prepared}:{}),expiresAt:createdAt+604800000,fingerprint:"fixture",envelope:{senderKey:own.curve25519,recipientKey:other.curve25519,body:"ciphertext"},proof:{createdAt,timestamp:now}};
    const args=[actor,peer,actor==="alice"?"2":"3",own.deviceId,own.ed25519,own.curve25519,other.deviceId,other.ed25519,other.curve25519,action,String(now),key,JSON.stringify(record),generation,"fixture",scope,prepared,active,expected];
    const [status,body]=(await evalLua(script,keys,args)).split("\n");return [Number(status),JSON.parse(body)];
  }
  assert.equal((await call("send","missing"))[0],0);
  await redis(["SET","policy",policy,"EX","60"]);
  assert.equal((await call("send","expiring"))[0],0);
  await redis(["SET","policy",policy]);
  const v1Policy=policy.replace("chatplus-e2ee-direct-v2:","chatplus-e2ee-direct-v1:");
  await redis(["SET","policy",v1Policy]);
  assert.equal((await call("send","obsolete-policy",{expected:v1Policy}))[0],0);
  assert.equal(await redis(["EXISTS","nonce:obsolete-policy"]),"0");
  assert.equal(await redis(["HLEN","inbox"]),"0");
  await redis(["SET","policy",policy]);
  assert.equal((await call("send","stale",{expected:policy+" "}))[0],0);
  assert.equal((await call("send","wrong-id",{active:"d".repeat(32)}))[0],0);
  assert.equal((await call("send","both-scopes",{prepared:activation}))[0],0);
  assert.equal((await call("send","pre-cutover",{createdAt:now-2000}))[0],0);
  assert.equal(await redis(["EXISTS","nonce:pre-cutover"]),"0");
  assert.equal((await call("send","peer"))[0],1);
  assert.equal((await call("pull","direct",{actor:"bob",peer:"alice",own:b,other:a}))[1].events[0].directActivationId,activation);
  assert.equal((await call("pull","preparation",{actor:"bob",peer:"alice",own:b,other:a,active:"",prepared:activation}))[0],0);
  assert.deepEqual((await call("pull","test",{actor:"bob",peer:"alice",own:b,other:a,active:""}))[1].events,{});
  assert.equal((await call("ack","test-ack",{actor:"bob",peer:"alice",own:b,other:a,active:""}))[0],0);
  assert.equal((await call("send","sibling",{peer:"alice",other:s,scope:"bob",key:"event:sibling"}))[0],1);
  assert.equal((await call("pull","sibling-pull",{peer:"alice",own:s,other:a,scope:"bob",key:"event:sibling"}))[1].events[0].directActivationId,activation);
  await redis(["HSET","registry:alice",s.deviceId,JSON.stringify({...s,revokedAt:now})]);
  assert.equal((await call("pull","revoked",{peer:"alice",own:s,other:a,scope:"bob",key:"event:sibling"}))[0],0);
  assert.equal(await redis(["EXISTS","nonce:revoked"]),"0");
  await redis(["HSET","registry:bob",b.deviceId,JSON.stringify({...b,revokedAt:now})]);
  assert.equal((await call("pull","revoked-direct",{actor:"bob",peer:"alice",own:b,other:a}))[0],0);
  assert.equal(await redis(["EXISTS","nonce:revoked-direct"]),"0");
  await redis(["HSET","registry:bob",b.deviceId,JSON.stringify(b)]);
  assert.equal((await call("ack","direct-ack",{actor:"bob",peer:"alice",own:b,other:a}))[1].state,"acknowledged");
  await redis(["SET","generation","f".repeat(64)]);
  assert.equal((await call("send","friendship-changed"))[0],0);
  assert.equal(await redis(["GET","policy"]),policy);
});


for(const live of [false,true]) test((live?"production":"staging")+" cutover requires both explicit approvals and atomically creates one permanent latch",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const prefix=live?"":"staging:";
  const actionName=live?"commit-production-direct":"commit-staging-pilot";
  const script=lua("src/lib/e2ee/consent-store.ts","consentAtomic");
  const a={deviceId:"alice-device",ed25519:"sign-a",curve25519:"curve-a",revokedAt:null},b={deviceId:"bob-device",ed25519:"sign-b",curve25519:"curve-b",revokedAt:null};
  const pub=({deviceId,ed25519,curve25519})=>({deviceId,ed25519,curve25519});
  const index=[];
  for(const [account,version,d] of [["alice",2,a],["bob",3,b]]){
    await redis(["SET",prefix+"user:"+account,JSON.stringify({id:account,auth:{sessionVersion:version}})]);
    await redis(["HSET",prefix+"registry:"+account,d.deviceId,JSON.stringify(d)]);
    index.push({accountId:account,deviceId:d.deviceId,matrixUser:"@"+account+":test"});
    await redis(["SET",prefix+"bundle:"+d.deviceId,JSON.stringify({device_keys:{user_id:"@"+account+":test",device_id:d.deviceId,keys:{["ed25519:"+d.deviceId]:d.ed25519,["curve25519:"+d.deviceId]:d.curve25519}}})]);
  }
  await redis(["SADD",prefix+"friends:alice","bob"]);await redis(["SADD",prefix+"friends:bob","alice"]);
  const generation="a".repeat(64),offer="c".repeat(32),room="!chatplus-direct-"+"d".repeat(64)+":chatplus.invalid";
  await redis(["SET",prefix+"generation",generation]);
  async function call(action,nonce,{actor="alice",batch=[],directId="",revision="",gate=live?"production-direct":"staging-only",unprefixed=false,expectedRoom=room}={}){
    const peer=actor==="alice"?"bob":"alice",own=actor==="alice"?a:b,other=actor==="alice"?b:a;
    const keys=["user:"+actor,"user:"+peer,"registry:"+actor,"registry:"+peer,"friends:"+actor,"friends:"+peer,"nonce:"+nonce,"consent","policy","generation","legacy:a","legacy:b","outbox:a","outbox:b",...index.map(d=>"bundle:"+d.deviceId),"upload"].map(key=>prefix+""+key);
    if(unprefixed)keys[8]=live?"staging:policy":"policy";
    const args=[actor,peer,actor==="alice"?"2":"3",own.deviceId,own.ed25519,own.curve25519,action,String(Date.now()),offer,JSON.stringify([pub(own)]),JSON.stringify([pub(other)]),"86400000",JSON.stringify(index),generation,JSON.stringify(batch),"test-room",require("node:crypto").randomBytes(16).toString("hex"),"[]",revision,directId,directId?expectedRoom:"",gate];
    const [status,body]=(await evalLua(script,keys,args)).split("\n");return [Number(status),JSON.parse(body)];
  }
  assert.equal((await call("propose","propose"))[0],1);
  const accepted=(await call("accept","accept",{actor:"bob"}))[1];
  const candidate=accepted.directPreparationId,epoch=accepted.readinessEpoch;
  const proof=(sender,recipient,version)=>({readinessEpoch:epoch,generation,roomId:room,sessionId:"session-"+sender.deviceId,senderDeviceId:sender.deviceId,recipientDeviceId:recipient.deviceId,sender:pub(sender),recipient:pub(recipient),recipientAuthVersion:version,signedAt:Date.now(),expiresAt:Date.now()+300000});
  assert.equal((await call("attest","a-proof",{directId:candidate,batch:[proof(a,b,3)]}))[0],1);
  const complete=(await call("attest","b-proof",{actor:"bob",directId:candidate,batch:[proof(b,a,2)]}))[1];
  let revision=complete.activationPreparation.revision;
  const approve=async()=>{
    assert.equal((await call("approve-preparation","a-prep-"+revision,{revision}))[0],1);
    const both=(await call("approve-preparation","b-prep-"+revision,{actor:"bob",revision}))[1];
    assert.equal(both.pilotCutover.eligible,true);
  };
  const commit=(nonce,options={})=>call(actionName,nonce,{revision,directId:candidate,...options});
  assert.equal(complete.pilotCutover.eligible,false);
  // A fresh attempt before preparation approvals fails and invalidates the snapshot.
  assert.equal((await commit("missing-prep"))[0],-5);
  revision=(await call("status","new-revision"))[1].activationPreparation.revision;
  await approve();
  assert.equal(await redis(["EXISTS",prefix+"policy"]),"0");
  assert.equal((await call(live?"commit-staging-pilot":"commit-production-direct","wrong-scope",{revision,directId:candidate}))[0],0);
  assert.equal((await commit("flag-off",{gate:""}))[0],0);
  assert.equal((await commit("unprefixed",{unprefixed:true}))[0],0);
  assert.equal(await redis(["EXISTS","policy"]),"0");
  assert.equal((await commit("wrong-candidate",{directId:"f".repeat(32)}))[0],-2);
  assert.equal((await commit("wrong-room",{expectedRoom:"wrong"}))[0],-3);
  const first=(await commit("alice-commit"))[1];
  assert.equal(first.pilotCutover.approvedByMe,true);
  assert.equal(first.pilotCutover.committed,false);
  assert.equal((await commit("alice-repeat"))[1].pilotCutover.approvedByPeer,false);
  assert.equal(await redis(["EXISTS",prefix+"policy"]),"0");
  await redis(["ZADD",prefix+"legacy:b","1","legacy"]);
  assert.equal((await commit("blocked",{actor:"bob"}))[0],-5);
  assert.equal(await redis(["ZCARD",prefix+"legacy:b"]),"1");
  assert.equal(await redis(["EXISTS",prefix+"policy"]),"0");
  await redis(["ZREM",prefix+"legacy:b","legacy"]);
  revision=(await call("status","after-blocker"))[1].activationPreparation.revision;
  await approve();
  assert.equal((await commit("second-first",{actor:"bob"}))[1].pilotCutover.committed,false);
  const final=(await commit("last"))[1];
  assert.equal(final.pilotCutover.committed,true);
  assert.equal(final.plaintextBlocked,true);
  assert.equal(final.encryptionActive,false);
  const raw=await redis(["GET",prefix+"policy"]);
  const policy=JSON.parse(raw.slice("chatplus-e2ee-direct-v2:".length));
  assert.equal(policy.activationId,candidate);
  assert.equal(policy.roomId,room);
  assert.deepEqual(policy.participants,["alice","bob"]);
  assert.equal(await redis(["TTL",prefix+"policy"]),"-1");
  assert.equal((await commit("repeat-after-commit"))[0],-4);
  assert.equal((await call("cancel","cancel-after"))[0],1);
  assert.equal(await redis(["GET",prefix+"policy"]),raw);
});


test("indexed direct history migrates bounded pilot rows, scales beyond 64 and never leaks unseen or expired events",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/lib/e2ee/message-store.ts","experimentalMessageAtomic");
  const a={deviceId:"alice-device",ed25519:"a-ed",curve25519:"a-curve",revokedAt:null},b={deviceId:"bob-device",ed25519:"b-ed",curve25519:"b-curve",revokedAt:null},c={deviceId:"bob-new-device",ed25519:"c-ed",curve25519:"c-curve",revokedAt:null};
  const pub=({deviceId,ed25519,curve25519})=>({deviceId,ed25519,curve25519});
  const now=Date.now(),day=86400000,generation="a".repeat(64),activationId="b".repeat(32),room="!chatplus-direct-"+"c".repeat(64)+":chatplus.invalid";
  const policy="chatplus-e2ee-direct-v2:"+JSON.stringify({version:1,mode:"encrypted-direct",participants:["alice","bob"],generation,activationId,roomId:room,activatedAt:now-40*day});
  await redis(["SET","user:alice",JSON.stringify({id:"alice",auth:{sessionVersion:2}})]);
  await redis(["SET","user:bob",JSON.stringify({id:"bob",auth:{sessionVersion:3}})]);
  await redis(["SADD","friends:alice","bob"]);await redis(["SADD","friends:bob","alice"]);
  await redis(["HSET","registry:alice",a.deviceId,JSON.stringify(a)]);
  await redis(["HSET","registry:bob",b.deviceId,JSON.stringify(b)]);
  await redis(["SET","generation",generation]);await redis(["SET","policy",policy]);
  const make=(n,createdAt=now-1000,retention=30*day,recipients=[b])=>({eventId:"event-"+n,roomId:room,activationId,senderAccountId:"alice",peerAccountId:"bob",senderDeviceId:a.deviceId,content:{device_id:a.deviceId,sender_key:a.curve25519,ciphertext:"ciphertext-only"},recipients:recipients.map(pub),ownRecipients:[],fingerprint:"fingerprint-"+n,createdAt,expiresAt:createdAt+retention,proof:{timestamp:now}});
  const expired={...make(1,now-8*day,7*day),queuedAt:now-8*day,sequence:1};
  const old={...make(2,now-day,7*day),queuedAt:now-day,sequence:2};
  await redis(["HSET","history","event-1",JSON.stringify(expired),"event-2",JSON.stringify(old)]);
  await redis(["SET","sequence","2","EX","691200"]);
  async function call(action,nonce,{actor="alice",device=actor==="alice"?a:b,after=0,record=make(3),key=record.eventId}={}){
    const peer=actor==="alice"?"bob":"alice";
    const keys=["user:"+actor,"user:"+peer,"registry:"+actor,"registry:"+peer,"friends:"+actor,"friends:"+peer,"nonce:"+nonce,"history","sequence","generation","policy","seq-index","expiry-index","version"];
    const args=[actor,peer,actor==="alice"?"2":"3",device.deviceId,device.ed25519,device.curve25519,action,String(now),room,key,JSON.stringify(record),String(after),generation,"direct",policy,activationId];
    const [status,body]=(await evalLua(script,keys,args)).split("\n");return [Number(status),JSON.parse(body)];
  }
  // A v1 server cannot accept the new v2 persistent policy; emulate its
  // exact prefix check with the same real Redis transaction.
  const oldScript=script.replace("chatplus-e2ee-direct-v2:","chatplus-e2ee-direct-v1:");
  const oldKeys=["user:alice","user:bob","registry:alice","registry:bob","friends:alice","friends:bob","nonce:old-writer","history","sequence","generation","policy","seq-index","expiry-index","version"];
  const oldArgs=["alice","bob","2",a.deviceId,a.ed25519,a.curve25519,"send",String(now),room,"event-3",JSON.stringify(make(3)), "0",generation,"direct",policy,activationId];
  assert.equal((await evalLua(oldScript,oldKeys,oldArgs)).split("\n")[0],"0");
  assert.equal(await redis(["EXISTS","nonce:old-writer"]),"0");
  assert.equal(await redis(["HLEN","history"]),"2");
  assert.equal(await redis(["GET","sequence"]),"2");
  const oldPolicy=policy.replace("chatplus-e2ee-direct-v2:","chatplus-e2ee-direct-v1:");
  await redis(["SET","policy",oldPolicy]);
  assert.equal((await evalLua(script,oldKeys,[...oldArgs.slice(0,14),oldPolicy,activationId])).split("\n")[0],"0");
  assert.equal(await redis(["EXISTS","nonce:old-writer"]),"0");
  assert.equal(await redis(["HLEN","history"]),"2");
  await redis(["SET","policy",policy]);
  const migrated=(await call("history","migrate",{actor:"bob"}))[1];
  assert.equal(migrated.events.length,1);
  assert.equal(migrated.events[0].sequence,2);
  assert.equal(migrated.events[0].expiresAt,old.expiresAt);
  assert.equal(await redis(["HEXISTS","history","event-1"]),"0");
  assert.equal(await redis(["TTL","sequence"]),"-1");
  for(let n=3;n<=84;n++){
    const result=await call("send","send-"+n,{record:make(n)});
    assert.equal(result[0],1);
    assert.equal(result[1].sequence,n);
  }
  // Simulate restoring an older counter with an otherwise intact index.
  await redis(["SET","sequence","83"]);
  assert.equal((await call("send","counter-behind",{record:make(85)}))[0],-6);
  assert.equal((await call("history","counter-behind-page",{actor:"bob"}))[0],-6);
  assert.equal(await redis(["GET","sequence"]),"83");
  assert.equal(await redis(["HEXISTS","history","event-85"]),"0");
  assert.equal(await redis(["ZCOUNT","seq-index","84","84"]),"1");
  await redis(["SET","sequence","84"]);
  const retry=await call("send","retry-84",{record:make(84)});
  assert.equal(retry[1].duplicate,true);
  assert.equal(retry[1].sequence,84);
  assert.equal(await redis(["HLEN","history"]),"83");
  // An exclusive cursor would skip event-22 if its score tied the last
  // visible message. The 81st scanned row also protects a filtered page.
  await redis(["ZADD","seq-index","21","event-22"]);
  assert.equal((await call("history","page-tie",{actor:"bob"}))[0],-6);
  await redis(["ZADD","seq-index","22","event-22"]);
  const page=(await call("history","first-page",{actor:"bob"}))[1];
  assert.equal(page.events.length,20);
  assert.equal(page.nextAfter,21);
  assert.equal(page.hasMore,true);
  const second=(await call("history","second-page",{actor:"bob",after:page.nextAfter}))[1];
  assert.equal(second.events[0].sequence,22);
  await redis(["HSET","registry:bob",c.deviceId,JSON.stringify(c)]);
  const newRecord=make(85,now-1000,30*day,[b,c]);
  assert.equal((await call("send","new-roster",{record:newRecord}))[0],1);
  await redis(["ZADD","seq-index","81","event-82"]);
  assert.equal((await call("history","scan-tie",{actor:"bob",device:c}))[0],-6);
  await redis(["ZADD","seq-index","82","event-82"]);
  const invisible=(await call("history","new-device-first",{actor:"bob",device:c}))[1];
  assert.deepEqual(invisible.events,{});
  assert.equal(invisible.nextAfter,81);
  assert.equal(invisible.hasMore,true);
  const visible=(await call("history","new-device-next",{actor:"bob",device:c,after:invisible.nextAfter}))[1];
  assert.equal(visible.events.length,1);
  assert.equal(visible.events[0].sequence,85);
  assert.equal(visible.hasMore,false);
  // Insert expired and quota fixtures directly into this disposable Redis.
  // This exercises bounded pruning and quota rejection without 2,000 HTTP calls.
  const expiredRow={...make(86,now-31*day,30*day),sequence:86,queuedAt:now-31*day};
  await redis(["HSET","history","event-86",JSON.stringify(expiredRow)]);
  await redis(["ZADD","seq-index","86","event-86"]);
  await redis(["ZADD","expiry-index",String(expiredRow.expiresAt),"event-86"]);
  await redis(["SET","sequence","86"]);
  // A bad second expiry score must leave even the first valid row untouched.
  const later={...make(87,now-31*day+500,30*day),sequence:87,queuedAt:now-31*day+500};
  await redis(["HSET","history","event-87",JSON.stringify(later)]);
  await redis(["ZADD","seq-index","87","event-87"]);
  await redis(["ZADD","expiry-index",String(later.expiresAt+1),"event-87"]);
  await redis(["SET","sequence","87"]);
  assert.equal((await call("history","bad-expiry",{actor:"bob",after:85}))[0],-6);
  for(const id of ["event-86","event-87"]){
    assert.equal(await redis(["HEXISTS","history",id]),"1");
    assert.ok(await redis(["ZSCORE","seq-index",id]));
    assert.ok(await redis(["ZSCORE","expiry-index",id]));
  }
  await redis(["ZADD","expiry-index",String(later.expiresAt),"event-87"]);
  assert.equal((await call("history","prune",{actor:"bob",after:85}))[0],1);
  assert.equal(await redis(["HEXISTS","history","event-87"]),"0");
  // The counter may legitimately exceed the last retained sequence.
  assert.equal((await call("history","after-prune",{actor:"bob",after:85}))[0],1);
  assert.equal(await redis(["HEXISTS","history","event-86"]),"0");
  const seed=JSON.stringify({...make(87,now-1000,30*day,[b,c]),queuedAt:now,sequence:87});
  await evalLua("local row=cjson.decode(ARGV[1]);for n=87,2050 do row.sequence=n;row.eventId='event-'..n;row.fingerprint='fingerprint-'..n;local id=row.eventId;redis.call('HSET',KEYS[1],id,cjson.encode(row));redis.call('ZADD',KEYS[2],n,id);redis.call('ZADD',KEYS[3],row.expiresAt,id) end;redis.call('SET',KEYS[4],'2050');return 1",["history","seq-index","expiry-index","sequence"],[seed]);
  assert.equal(await redis(["HLEN","history"]),"2048");
  assert.equal((await call("send","quota",{record:make(2051,now-1000,30*day,[b,c])}))[0],-4);
  assert.equal(await redis(["HEXISTS","history","event-2"]),"1");
  assert.equal(await redis(["GET","sequence"]),"2050");
  await redis(["ZREM","seq-index","event-2"]);
  assert.equal((await call("history","corrupt",{actor:"bob"}))[0],-6);
  assert.equal((await call("send","corrupt-send",{record:make(2051,now-1000,30*day,[b,c])}))[0],-6);
  assert.equal(await redis(["GET","policy"]),policy);
});


test("direct receipt reconciles exact ciphertext after roster changes without resending or leaking other senders",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/lib/e2ee/message-store.ts","experimentalMessageAtomic");
  const a={deviceId:"alice-device",ed25519:"a-ed",curve25519:"a-curve",revokedAt:null},b={deviceId:"bob-device",ed25519:"b-ed",curve25519:"b-curve",revokedAt:null},s={deviceId:"alice-sibling",ed25519:"s-ed",curve25519:"s-curve",revokedAt:null};
  const now=Date.now(),generation="a".repeat(64),activationId="b".repeat(32),eventId="c".repeat(32),fingerprint="d".repeat(64),room="!chatplus-direct-"+"e".repeat(64)+":chatplus.invalid";
  const policy="chatplus-e2ee-direct-v2:"+JSON.stringify({version:1,mode:"encrypted-direct",participants:["alice","bob"],generation,activationId,roomId:room,activatedAt:now-10000});
  await redis(["SET","user:alice",JSON.stringify({id:"alice",auth:{sessionVersion:2}})]);
  await redis(["SET","user:bob",JSON.stringify({id:"bob",auth:{sessionVersion:3}})]);
  await redis(["HSET","registry:alice",a.deviceId,JSON.stringify(a)]);
  await redis(["HSET","registry:bob",b.deviceId,JSON.stringify(b)]);
  await redis(["SADD","friends:alice","bob"]);await redis(["SADD","friends:bob","alice"]);
  await redis(["SET","generation",generation]);await redis(["SET","policy",policy]);
  const record={eventId,roomId:room,activationId,senderAccountId:"alice",peerAccountId:"bob",senderDeviceId:a.deviceId,content:{device_id:a.deviceId,sender_key:a.curve25519,ciphertext:"ciphertext-only"},recipients:[b],ownRecipients:[],fingerprint,createdAt:now-1000,expiresAt:now-1000+2592000000,proof:{timestamp:now}};
  async function call(action,nonce,{actor="alice",device=actor==="alice"?a:b,lookup=eventId,hash=fingerprint,key="sender-key",version=actor==="alice"?2:3}={}){
    const peer=actor==="alice"?"bob":"alice";
    const keys=["user:"+actor,"user:"+peer,"registry:"+actor,"registry:"+peer,"friends:"+actor,"friends:"+peer,"nonce:"+nonce,"history","sequence","generation","policy","seq-index","expiry-index","version"];
    const args=[actor,peer,String(version),device.deviceId,device.ed25519,device.curve25519,action,String(now),room,key,JSON.stringify(record),"0",generation,"direct",policy,activationId,lookup,hash];
    const [status,body]=(await evalLua(script,keys,args)).split("\n");return [Number(status),JSON.parse(body)];
  }
  assert.deepEqual((await call("receipt","not-yet"))[1],{state:"unknown",eventId});
  assert.equal((await call("send","first"))[0],1);
  assert.deepEqual((await call("receipt","lost-response"))[1],{state:"accepted",eventId,sequence:1,fingerprint});
  assert.equal((await call("receipt","wrong-fingerprint",{hash:"f".repeat(64)}))[0],-2);
  assert.equal((await call("receipt","wrong-event",{lookup:"f".repeat(32)}))[0],0);
  assert.equal((await call("receipt","other-account",{actor:"bob"}))[0],0);
  await redis(["HSET","registry:alice",s.deviceId,JSON.stringify(s)]);
  assert.equal((await call("send","roster-changed"))[0],-3);
  assert.equal((await call("receipt","changed-roster"))[1].state,"accepted");
  assert.equal((await call("receipt","sibling",{device:s}))[0],0);
  assert.equal((await call("receipt","stale-session",{version:1}))[0],0);
  assert.equal(await redis(["HLEN","history"]),"1");
  assert.equal(await redis(["GET","sequence"]),"1");
  await redis(["HSET","registry:alice",a.deviceId,JSON.stringify({...a,revokedAt:now})]);
  for(const action of ["send","history"]){
    assert.equal((await call(action,"revoked-"+action))[0],0);
    assert.equal(await redis(["EXISTS","nonce:revoked-"+action]),"0");
  }
  assert.equal(await redis(["HLEN","history"]),"1");
  assert.equal(await redis(["GET","sequence"]),"1");
  assert.equal((await call("receipt","revoked"))[0],0);
  assert.equal(await redis(["EXISTS","nonce:revoked"]),"0");
});


test("staging direct policy migration is atomic, preserves ciphertext and reconciles lost responses",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  // This CI job intentionally runs without application node_modules.
  // Exercise the exact production utility Lua via the dependency-free extractor.
  const migrateAtomic=lua("scripts/migrate-staging-e2ee-policy.cjs","migrateAtomic");
  const {createHash}=require("node:crypto");
  const digest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const origin="https://chatplus-git-staging-soumya100s-projects.vercel.app",pair=["alice","bob"];
  const generation="a".repeat(64),activationId="b".repeat(32),activatedAt=Date.now()-1000;
  const roomId="!chatplus-direct-"+digest(["chatplus-e2ee-direct-room-v1",origin,...pair,generation,activationId])+":chatplus.invalid";
  const raw="chatplus-e2ee-direct-v1:"+JSON.stringify({version:1,mode:"encrypted-direct",participants:pair,generation,activationId,roomId,activatedAt});
  const room=digest(["direct",origin,roomId,activationId]);
  const p={before:raw,after:raw.replace("chatplus-e2ee-direct-v1:","chatplus-e2ee-direct-v2:"),generation,pair,activatedAt,
    keys:["staging:e2ee:conversation-policy:"+digest(["direct",...pair]),"staging:e2ee:friendship-generation:"+digest(pair),
      ...pair.map(id=>"staging:user:"+id+":friends"),"staging:e2ee:direct-messages:"+room,"staging:e2ee:direct-message-sequence:"+room,
      "staging:e2ee:direct-sequence-index:"+room,"staging:e2ee:direct-expiry-index:"+room,"staging:e2ee:direct-index-version:"+room]};
  const [policy,g,a,b,history,counter,seq,expiry,marker]=p.keys;
  const call=(action,keys=p.keys)=>evalLua(migrateAtomic,keys,[p.before,p.after,p.generation,...p.pair,String(p.activatedAt),action]);
  await redis(["SET",policy,raw]);await redis(["SET",g,generation]);
  await redis(["SADD",a,"bob"]);await redis(["SADD",b,"alice"]);
  const ciphertext=JSON.stringify({ciphertext:"opaque-test-fixture",sequence:1});
  await redis(["HSET",history,"message",ciphertext]);await redis(["SET",counter,"1"]);
  assert.equal(await call("inspect"),"blocked","nonempty unindexed history is not automatically migrated");
  await redis(["ZADD",seq,"1","message"]);await redis(["ZADD",expiry,String(Date.now()+60000),"message"]);await redis(["SET",marker,"v1"]);
  await redis(["EXPIRE",history,"60"]);await redis(["EXPIRE",seq,"60"]);await redis(["EXPIRE",expiry,"60"]);
  assert.equal(await call("inspect"),"eligible");
  assert.equal(await redis(["GET",policy]),raw);
  await redis(["ZREM",expiry,"message"]);await redis(["ZADD",expiry,String(Date.now()+60000),"wrong"]);
  assert.equal(await call("apply"),"blocked","equal counts cannot hide mismatched membership");
  await redis(["ZREM",expiry,"wrong"]);await redis(["ZADD",expiry,String(Date.now()+60000),"message"]);
  await redis(["SET",g,"c".repeat(64)]);
  assert.equal(await call("apply"),"blocked");
  await redis(["SET",g,generation]);
  await redis(["EXPIRE",policy,"60"]);
  assert.equal(await call("apply"),"blocked");
  await redis(["PERSIST",policy]);
  assert.equal(await call("apply",["production:policy",...p.keys.slice(1)]),"blocked");
  assert.equal(await redis(["GET",policy]),raw);
  const expiryScore=await redis(["ZSCORE",expiry,"message"]);
  const beforeTtl=Number(await redis(["PTTL",history]));
  const results=await Promise.all([call("apply"),call("apply")]);
  assert.deepEqual(results.sort(),["already-v2","migrated"]);
  assert.equal(await redis(["GET",policy]),p.after);
  assert.equal(await redis(["TTL",policy]),"-1");
  assert.equal(await redis(["HGET",history,"message"]),ciphertext);
  assert.equal(await redis(["GET",counter]),"1");
  assert.equal(await redis(["ZSCORE",seq,"message"]),"1");
  assert.equal(await redis(["ZSCORE",expiry,"message"]),expiryScore);
  const afterTtl=Number(await redis(["PTTL",history]));
  assert.ok(afterTtl>0&&afterTtl<=beforeTtl);
  assert.equal(await call("inspect"),"already-v2");
  assert.equal(await call("apply"),"already-v2");
});

test("unindexed v1 ciphertext recovery requires explicit approval and preserves rows and sequence",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("scripts/migrate-staging-e2ee-policy.cjs","migrateAtomic");
  const keys=["staging:policy","staging:generation","staging:friends:a","staging:friends:b","staging:history","staging:counter","staging:seq","staging:expiry","staging:marker"];
  const [policy,g,a,b,history,counter,seq,expiry,marker]=keys;
  const now=Date.now(),generation="a".repeat(64),activationId="b".repeat(32),roomId="!chatplus-direct-"+"c".repeat(64)+":chatplus.invalid",activatedAt=now-10*86400000;
  const payload=JSON.stringify({version:1,mode:"encrypted-direct",participants:["alice","bob"],generation,activationId,roomId,activatedAt});
  const before="chatplus-e2ee-direct-v1:"+payload,after="chatplus-e2ee-direct-v2:"+payload;
  const call=action=>evalLua(script,keys,[before,after,generation,"alice","bob",String(activatedAt),action,roomId,activationId]);
  const make=(sequence,createdAt,eventId)=>({roomId,activationId,sequence,createdAt,expiresAt:createdAt+604800000,senderAccountId:"alice",peerAccountId:"bob",eventId,senderDeviceId:"alice-device",content:{device_id:"alice-device",ciphertext:"opaque-test-fixture"},fingerprint:"d".repeat(64)});
  const first=make(2,now-8*86400000,"1".repeat(32)),second=make(5,now-1000,"2".repeat(32));
  const raw1=JSON.stringify(first),raw2=JSON.stringify(second);
  await redis(["SET",policy,before]);await redis(["SET",g,generation]);
  await redis(["SADD",a,"bob"]);await redis(["SADD",b,"alice"]);
  await redis(["HSET",history,"row-1",raw1,"row-2",raw2]);await redis(["PEXPIRE",history,"691200000"]);
  await redis(["SET",counter,"9","PX","691200000"]);
  assert.equal(await call("inspect"),"eligible-unindexed");
  assert.equal(await redis(["EXISTS",seq,expiry,marker]),"0");
  assert.equal(await call("apply"),"blocked");
  assert.equal(await redis(["GET",policy]),before);
  await redis(["HSET",history,"row-2",JSON.stringify({...second,sequence:2})]);
  assert.equal(await call("apply-unindexed"),"blocked");
  assert.equal(await redis(["EXISTS",seq,expiry,marker]),"0");
  await redis(["HSET",history,"row-2",JSON.stringify({...second,activationId:"e".repeat(32)})]);
  assert.equal(await call("apply-unindexed"),"blocked");
  await redis(["HSET",history,"row-2",raw2]);
  await redis(["ZADD",seq,"2","row-1"]);
  assert.equal(await call("apply-unindexed"),"blocked","partial index must not be silently rebuilt");
  await redis(["DEL",seq]);
  const ttlBefore=Number(await redis(["PTTL",history]));
  assert.deepEqual((await Promise.all([call("apply-unindexed"),call("apply-unindexed")])).sort(),["already-v2","migrated"]);
  assert.equal(await redis(["GET",policy]),after);
  assert.equal(await redis(["TTL",policy]),"-1");
  assert.equal(await redis(["HGET",history,"row-1"]),raw1);
  assert.equal(await redis(["HGET",history,"row-2"]),raw2);
  assert.equal(await redis(["GET",counter]),"9");
  assert.equal(await redis(["TTL",counter]),"-1");
  assert.equal(await redis(["ZSCORE",seq,"row-1"]),"2");
  assert.equal(await redis(["ZSCORE",seq,"row-2"]),"5");
  assert.equal(await redis(["ZSCORE",expiry,"row-1"]),String(first.expiresAt));
  assert.equal(await redis(["ZSCORE",expiry,"row-2"]),String(second.expiresAt));
  assert.equal(await redis(["GET",marker]),"v1");
  const ttlAfter=Number(await redis(["PTTL",history]));
  assert.ok(ttlAfter>0&&ttlAfter<=ttlBefore);
  assert.ok(Math.abs(Number(await redis(["PTTL",seq]))-ttlAfter)<1000);
  assert.equal(await call("inspect"),"already-v2");
});

test("legacy inventory atomically reads both aliases and refuses reserved or oversized histories",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("scripts/audit-staging-legacy-history.cjs","legacyInventoryAtomic");
  const keys=["staging:policy","staging:generation","staging:friends:a","staging:friends:b","staging:history:a","staging:history:b","staging:outbox:a","staging:outbox:b","staging:watermark"];
  const [policy,g,a,b,h1,h2,o1,o2,watermark]=keys;
  const gen="a".repeat(64),now=Date.now(),score=String(now-1000);
  const first=JSON.stringify({id:"one",senderId:"alice",receiverId:"bob",text:"synthetic",timestamp:Number(score)});
  const second=JSON.stringify({id:"two",senderId:"bob",receiverId:"alice",text:"synthetic",timestamp:Number(score)});
  const call=(override=keys)=>evalLua(script,override,["alice","bob"]);
  await redis(["SET",g,gen]);await redis(["SADD",a,"bob"]);await redis(["SADD",b,"alice"]);
  await redis(["ZADD",h1,score,first]);await redis(["ZADD",h2,score,second]);
  await redis(["ZADD",o1,score,"fixture-delivery"]);
  await redis(["SET",watermark,String(now+60000)]);
  const response=(await call()).split("\n");
  assert.deepEqual(response.slice(0,7),["1",gen,first+","+score,second+","+score,"1","0",String(now+60000)]);
  assert.ok(Number(response[7])>=now);
  assert.equal(await redis(["ZCARD",h1]),"1");
  assert.equal(await redis(["ZCARD",h2]),"1");
  assert.equal(await redis(["ZCARD",o1]),"1");
  await redis(["SET",policy,"reserved"]);
  assert.equal(await call(),"0");
  await redis(["DEL",policy]);
  await redis(["SREM",b,"alice"]);
  assert.equal(await call(),"0");
  await redis(["SADD",b,"alice"]);
  assert.equal(await call(["production:policy",...keys.slice(1)]),"0");
  await evalLua("for i=1,127 do redis.call('ZADD',KEYS[1],i,'fixture-'..i) end;return 1",[h1],[]);
  assert.equal(await call(),"2\n128\n1");
  assert.equal(await redis(["ZCARD",h1]),"128");
  assert.equal(await redis(["EXISTS",policy]),"0");
});

test("legacy approval challenge consumes once and rechecks friendship and device state atomically",{skip:!enabled},async()=>{
  await redis(["FLUSHDB"]);
  const script=lua("src/lib/e2ee/legacy-migration-challenge-store.ts","legacyApprovalChallengeAtomic");
  const keys=["staging:challenge","staging:policy","staging:generation","staging:user:a","staging:user:b","staging:devices:a","staging:devices:b","staging:friends:a","staging:friends:b"];
  const [challenge,policy,g,ua,ub,da,db,fa,fb]=keys;
  const now=Date.now(),generation="a".repeat(64);
  const a={accountId:"alice",deviceId:"alice-device",ed25519:"alice-key",curve25519:"alice-curve",authVersion:2};
  const b={accountId:"bob",deviceId:"bob-device",ed25519:"bob-key",curve25519:"bob-curve",authVersion:3};
  const batch={origin:"https://chatplus-git-staging-soumya100s-projects.vercel.app",participants:[a,b],generation,activationId:"a".repeat(32),roomId:"!chatplus-direct-"+"a".repeat(64)+":chatplus.invalid",issuedAt:now-1000,expiresAt:now+60000,challenge:"b".repeat(32)};
  const prefix="chatplus-legacy-approval-issued-v1:",raw=prefix+JSON.stringify(batch);
  const call=(action,value=raw,ks=keys)=>evalLua(script,ks,[action,value]);
  const user=p=>JSON.stringify({id:p.accountId,auth:{sessionVersion:p.authVersion}});
  const device=p=>JSON.stringify({deviceId:p.deviceId,ed25519:p.ed25519,curve25519:p.curve25519,revokedAt:null});
  await redis(["SET",g,generation]);await redis(["SET",ua,user(a)]);await redis(["SET",ub,user(b)]);
  await redis(["HSET",da,a.deviceId,device(a)]);await redis(["HSET",db,b.deviceId,device(b)]);
  await redis(["SADD",fa,b.accountId]);await redis(["SADD",fb,a.accountId]);
  assert.equal(await call("consume"),"0");
  assert.equal(await call("issue",raw,["production:challenge",...keys.slice(1)]),"0");
  assert.equal(await call("issue",prefix+JSON.stringify({...batch,expiresAt:now-1})),"0");
  const approvalKeys=[...keys,"staging:signature:a","staging:signature:b","staging:history:a","staging:history:b","staging:outbox:a","staging:outbox:b","staging:watermark","staging:issued"];
  const legacyRow=JSON.stringify({id:"fixture-one",senderId:"alice",receiverId:"bob",text:"fixture",timestamp:now-1000});
  const legacyScore=String(now-1000),expected=JSON.stringify([[legacyRow,legacyScore],[],""]);
  await redis(["ZADD",approvalKeys[11],legacyScore,legacyRow]);
  const collect=(action,actor,version,signature="",value=raw,source=expected)=>evalLua(script,approvalKeys,[action,value,actor,String(version),signature,source]);
  assert.equal(await call("issue"),"0","unverified issuance disabled");
  const direct={version:1,mode:"encrypted-direct",participants:["alice","bob"],generation,activationId:batch.activationId,roomId:batch.roomId,activatedAt:now-2000};
  const encode=record=>"chatplus-e2ee-direct-v2:"+JSON.stringify(record);
  assert.equal(await collect("issue-snapshot","alice",2),"0","missing direct room");
  for(const patch of [{participants:["bob","alice"]},{activationId:"c".repeat(32)},{roomId:"wrong"},{activatedAt:now},{unexpected:true}]){
    await redis(["SET",policy,encode({...direct,...patch})]);
    assert.equal(await collect("issue-snapshot","alice",2),"0");
  }
  await redis(["SET",policy,encode(direct),"PX","60000"]);
  assert.equal(await collect("issue-snapshot","alice",2),"0");
  await redis(["SET",policy,encode(direct)]);
  assert.ok((await collect("issue-snapshot","alice",2)).startsWith("chatplus-legacy-source-v1:"));
  await redis(["ZADD",approvalKeys[12],legacyScore,"changed"]);
  assert.equal(await collect("issue","alice",2),"0");
  await redis(["DEL",approvalKeys[12]]);
  assert.equal(await redis(["EXISTS",challenge]),"0");
  assert.deepEqual((await Promise.all([collect("issue","alice",2),collect("issue","alice",2)])).sort(),["0","1"]);
  assert.equal(await redis(["GET",challenge]),raw);
  assert.ok(Number(await redis(["PTTL",challenge]))>0);
  const snapshot=await collect("source-snapshot","alice",2);
  assert.ok(snapshot.startsWith("chatplus-legacy-source-v1:"));
  const parsed=JSON.parse(snapshot.slice("chatplus-legacy-source-v1:".length));
  assert.deepEqual(parsed[0],[legacyRow,legacyScore]);
  assert.equal(parsed[2],"");
  assert.equal(await collect("source-snapshot","mallory",2),"0");
  assert.equal(await collect("review","alice",2,"",raw,JSON.stringify([[],[],""])),"0");
  await redis(["ZADD",approvalKeys[12],legacyScore,"changed"]);
  assert.equal(await collect("review","alice",2),"0");
  await redis(["DEL",approvalKeys[12]]);
  await redis(["ZADD",approvalKeys[13],legacyScore,"pending"]);
  assert.equal(await collect("review","alice",2),"0");
  await redis(["DEL",approvalKeys[13]]);
  await redis(["SET",approvalKeys[16],"1"]);
  assert.equal(await collect("review","alice",2),"0");
  await redis(["DEL",approvalKeys[16]]);
  await redis(["SET",approvalKeys[15],String(now+600000)]);
  assert.equal(await collect("review","alice",2),"0");
  await redis(["DEL",approvalKeys[15]]);
  const aliceSignature="A".repeat(86),bobSignature="B".repeat(85)+"Q";
  assert.equal(await collect("review","alice",2),"1");
  assert.equal(await collect("review","mallory",2),"0");
  assert.equal(await collect("submit","alice",3,aliceSignature),"0");
  assert.equal(await collect("submit","alice",2,"bad"),"0");
  assert.equal(await collect("submit","alice",2,aliceSignature,prefix+JSON.stringify({...batch,challenge:"0".repeat(32)})),"0");
  assert.deepEqual((await Promise.all([collect("submit","alice",2,aliceSignature),collect("submit","alice",2,aliceSignature)])).sort(),["2","2"]);
  assert.equal(await collect("review","bob",3),"3");
  assert.equal(await collect("submit","alice",2,bobSignature),"0","cannot overwrite an existing approval");
  assert.equal(await collect("submit","bob",3,bobSignature),"4");
  assert.equal(await collect("review","alice",2),"4");
  assert.ok(Number(await redis(["PTTL",approvalKeys[9]]))>0);
  assert.ok(Number(await redis(["PTTL",approvalKeys[10]]))>0);
  await redis(["SET",ub,user({...b,authVersion:4})]);
  assert.equal(await collect("review","alice",2),"0");
  await redis(["SET",ub,user(b)]);
  assert.equal(await redis(["GET",challenge]),raw,"collection must not consume or activate");
  assert.equal(await redis(["GET",challenge]),raw);
  const consume=(value=raw,first=aliceSignature,second=bobSignature)=>evalLua(script,approvalKeys,["consume",value,"alice","2",first,expected,second]);
  assert.equal(await call("consume"),"0","old short form cannot bypass approval checks");
  assert.equal(await consume(raw,bobSignature,aliceSignature),"0");
  await redis(["ZADD",approvalKeys[12],legacyScore,"changed"]);
  assert.equal(await consume(),"0");
  await redis(["DEL",approvalKeys[12]]);
  assert.equal(await consume(prefix+JSON.stringify({...batch,challenge:"c".repeat(32)})),"0");
  await redis(["SET",g,"d".repeat(64)]);
  assert.equal(await consume(),"0");await redis(["SET",g,generation]);
  await redis(["SET",ub,user({...b,authVersion:4})]);
  assert.equal(await consume(),"0");await redis(["SET",ub,user(b)]);
  await redis(["HSET",da,a.deviceId,JSON.stringify({...JSON.parse(device(a)),revokedAt:now})]);
  assert.equal(await consume(),"0");await redis(["HSET",da,a.deviceId,device(a)]);
  await redis(["HSET",db,"extra-device",device({...b,deviceId:"extra-device"})]);
  assert.equal(await consume(),"0");await redis(["HDEL",db,"extra-device"]);
  await redis(["SET",policy,"reserved"]);
  assert.equal(await consume(),"0");await redis(["SET",policy,encode(direct)]);
  await redis(["SREM",fb,a.accountId]);
  assert.equal(await consume(),"0");await redis(["SADD",fb,a.accountId]);
  assert.deepEqual((await Promise.all([consume(),consume()])).sort(),["0","1"]);
  assert.equal(await redis(["GET",challenge]),"chatplus-legacy-approval-consumed-v1:"+JSON.stringify(batch));
  assert.equal(await redis(["TTL",challenge]),"-1");
  const consumed=await redis(["GET",challenge]);
  assert.ok((await collect("delivery-snapshot","alice",2,"",consumed)).startsWith("chatplus-legacy-source-v1:"));
  assert.equal(await collect("delivery-review","bob",3,"",consumed),"4");
  assert.equal(await collect("delivery-review","bob",3,"",raw),"0");
  await redis(["ZADD",approvalKeys[12],legacyScore,"changed"]);
  assert.equal(await collect("delivery-review","alice",2,"",consumed),"0");
  await redis(["DEL",approvalKeys[12]]);
  assert.equal(await collect("review","alice",2),"0");
  assert.equal(await collect("submit","alice",2,aliceSignature),"0");
  assert.equal(await call("consume"),"0");
  assert.equal(await call("issue",prefix+JSON.stringify({...batch,challenge:"e".repeat(32)})),"0");
  assert.equal(await redis(["GET",policy]),encode(direct));
});

test("staging storage audit reads Lua commits, isolates namespaces and rejects plaintext", {skip:!enabled}, async()=>{
  const { auditStorage } = require("../scripts/staging-e2ee-messages.cjs");
  const { createHash } = require("node:crypto");
  const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const script = lua("src/lib/e2ee/message-store.ts","experimentalMessageAtomic");
  const base = "https://chatplus.invalid", prefix = "staging:";
  const sentinel = "synthetic plaintext marker";
  const sender = {deviceId:"device-a",ed25519:"ed-a",curve25519:"curve-a",revokedAt:null};
  const recipient = {deviceId:"device-b",ed25519:"ed-b",curve25519:"curve-b",revokedAt:null};
  const bob = {id:"bob"};
  for (const generation of ["", "a".repeat(64)]) {
    await redis(["FLUSHDB"]);
    const roomId = "fixture-room";
    const context = {roomId,generation};
    const alice = {id:"alice",deviceId:sender.deviceId,context:{request:{
      get:async()=>({status:()=>200,json:async()=>context})
    }}};
    const now = Date.now();
    const record = {
      eventId:"fixture-event",roomId,senderAccountId:alice.id,peerAccountId:bob.id,
      senderDeviceId:sender.deviceId,recipients:[recipient],fingerprint:"fixture",
      content:{device_id:sender.deviceId,sender_key:sender.curve25519,
        algorithm:"m.megolm.v1.aes-sha2",ciphertext:"opaque-fixture"},
      createdAt:now-1000,expiresAt:now-1000+604800000,proof:{timestamp:now}
    };
    const room = digest(generation ? [base,"alice","bob",generation] : [base,"alice","bob"]);
    const history = prefix+"e2ee:experimental-messages:"+room;
    const field = digest([alice.id,sender.deviceId,record.eventId]);
    const keys = ["user:alice","user:bob","registry:alice","registry:bob","friends:alice",
      "friends:bob","nonce", "e2ee:experimental-messages:"+room,"sequence","generation","policy"]
      .map(key=>prefix+key);
    for (const [i,user,device,peer] of [[0,alice,sender,bob],[1,bob,recipient,alice]]) {
      await redis(["SET",keys[i],JSON.stringify({id:user.id,auth:{sessionVersion:2}})]);
      await redis(["HSET",keys[i+2],device.deviceId,JSON.stringify(device)]);
      await redis(["SADD",keys[i+4],peer.id]);
    }
    if (generation) await redis(["SET",keys[9],generation]);
    const args = ["alice","bob","2",sender.deviceId,sender.ed25519,sender.curve25519,
      "send",String(now),roomId,field,JSON.stringify(record),"0",generation,"experimental","",""];
    const audit = (scope,decode=false)=>auditStorage({
      hget:async(key,id)=>{
        const raw = await redis(["HGET",key,id]);
        return decode && raw ? JSON.parse(raw) : raw;
      }
    },scope,base,alice,bob,record,sentinel);
    for (const duplicate of [false,true]) {
      keys[6] = prefix+"nonce:"+duplicate;
      const [status,body] = (await evalLua(script,keys,args)).split("\n");
      assert.equal(status,"1");
      assert.equal(JSON.parse(body).duplicate,duplicate);
      assert.equal(await audit(prefix,duplicate),1);
    }
    await assert.rejects(audit("other:"),/must find the committed ciphertext/);
    const stored = JSON.parse(await redis(["HGET",history,field]));
    for (const [change,reason] of [
      [{sequence:0},/Invalid committed sequence/],
      [{preview:sentinel},/Synthetic plaintext leaked/],
      [{content:{...stored.content,body:"unexpected"}},/Plaintext fields stored/]
    ]) {
      await redis(["HSET",history,field,JSON.stringify({...stored,...change})]);
      await assert.rejects(audit(prefix),reason);
    }
  }
});

// Exercise Redis serialization on synthetic keys only. Provider snapshots
// and Blob contents require separate, isolated recovery verification.
test("Redis recovery: restore synthetic chat history and an expiring ownership record", { skip: !enabled }, async () => {
  const prefix = "ci:recovery:" + require("node:crypto").randomUUID();
  const keys = ["history", "owner", "history-copy", "owner-copy"].map(k => prefix + ":" + k);
  const message = JSON.stringify({ id: "fixture", fileName: "notes.txt", fileSize: 8192 });
  try {
    await redis(["ZADD", keys[0], "42", message]);
    await redis(["SET", keys[1], "fixture-owner", "PX", "60000"]);
    // Keep binary DUMP payloads inside Redis. DUMP excludes expiration.
    await evalLua(`
      for i = 1, 2 do
        local ttl = redis.call("PTTL", KEYS[i])
        if ttl == -2 or ttl == 0 then return redis.error_reply("missing source") end
        redis.call("RESTORE", KEYS[i+2], math.max(0, ttl), redis.call("DUMP", KEYS[i]))
      end
      return 1
    `, keys, []);
    await redis(["DEL", keys[0], keys[1]]);
    assert.equal(await redis(["ZRANGE", keys[2], "0", "-1"]), message);
    assert.equal(await redis(["ZSCORE", keys[2], message]), "42");
    assert.equal(await redis(["PTTL", keys[2]]), "-1");
    assert.equal(await redis(["GET", keys[3]]), "fixture-owner");
    const ttl = Number(await redis(["PTTL", keys[3]]));
    assert.ok(ttl > 0 && ttl <= 60000);
  } finally {
    await redis(["DEL", ...keys]);
  }
});
