const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/group-api-harness.cjs");

process.env.CRON_SECRET = "test-cron-secret";

const groupCreate = h.loadRoute("src/app/api/group/create/route.ts");
const groupList = h.loadRoute("src/app/api/group/list/route.ts");
const cron = h.loadRoute("src/app/api/cron/cleanup-expired-messages/route.ts");
const maintenance = h.loadRoute("src/app/api/maintenance/media-cleanup/route.ts");
const communityCreate = h.loadRoute("src/app/api/community/route.ts");
const communityMutate = h.loadRoute("src/app/api/community/[communityId]/route.ts");

const status = async response => ({ status: response.status, data: response.headers.get("content-type")?.includes("json") ? await h.body(response) : await response.text(), headers: response.headers });
const call = async (route, payload, url = "http://localhost/api/test") =>
  status(await route.POST(h.request(payload, "POST", url)));
const cronRun = async () => status(await cron.GET(new Request("http://localhost/api/cron/cleanup-expired-messages", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } })));

const maintenanceRun = async () => status(await maintenance.GET(new Request("http://localhost/api/maintenance/media-cleanup", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } })));

// ------------------------------------------------------------- group create
test("group create: registers the group, member indexes and notifies everyone", async () => {
  h.reset({ session: null });
  assert.equal((await call(groupCreate, { name: "Team" })).status, 401);
  h.reset();
  assert.equal((await call(groupCreate, { name: "x" })).status, 400, "name below 2 characters");
  assert.equal((await call(groupCreate, { name: "Team", memberIds: Array.from({ length: 256 }, () => "u") })).status, 400, "member list above 255");

  const created = await call(groupCreate, { name: "  Product team  ", description: "Roadmap", memberIds: ["member", "member", "admin"] });
  assert.equal(created.status, 201);
  const group = created.data.group;
  assert.equal(group.name, "Product team");
  assert.deepEqual(group.memberIds.sort(), ["admin", "member", "owner"]);
  assert.deepEqual(group.adminIds, ["owner"]);
  const members = h.getSetMembers(`group:${group.id}:members`);
  assert.ok(members.includes("owner") && members.includes("member"));
  assert.ok(h.getSetMembers("user:admin:groups").includes(group.id));
  assert.equal(h.pusherEvents.filter(event => event.event === "new_group").length, 3, "every member is notified");
});

// --------------------------------------------------------------- group list
test("group list: returns the caller's groups and skips missing records", async () => {
  h.reset({ session: null });
  assert.equal((await status(await groupList.GET())).status, 401);
  h.reset();
  assert.deepEqual(await h.body(await groupList.GET()), []);
  h.reset();
  h.seedSet("user:owner:groups", ["g1", "g2", "ghost"]);
  h.setGroup({ id: "g2", name: "Second", creatorId: "owner", memberIds: ["owner"], adminIds: ["owner"], settings: {} }, "g2");
  const groups = await h.body(await groupList.GET());
  assert.deepEqual(groups.map(group => group.id).sort(), ["g1", "g2"]);
});

// -------------------------------------------------------------- cron cleanup
test("cron cleanup: fails closed without or with a wrong secret", async () => {
  h.reset();
  const noSecret = await status(await cron.GET(new Request("http://localhost/api/cron/cleanup-expired-messages")));
  assert.equal(noSecret.status, 401, "missing secret must not run cleanup");
  const wrongSecret = await status(await cron.GET(new Request("http://localhost/api/cron/cleanup-expired-messages", { headers: { authorization: "Bearer wrong-secret" } })));
  assert.equal(wrongSecret.status, 401);
});

test("cron cleanup: removes expired messages and durably queues their attachments for maintenance", async () => {
  h.reset();
  const live = { id: "keep-me", senderId: "owner", text: "still fresh", timestamp: Date.now(), receiverId: "member" };
  const expired = { id: "kill-me", senderId: "owner", text: "gone soon", timestamp: Date.now() - 7200_000, receiverId: "member", expiresAt: Date.now() - 1000 };
  const blobUrl = "https://bucket.public.blob.vercel-storage.com/expired.png";
  const expiredWithMedia = { ...expired, mediaUrl: blobUrl, mediaType: "image" };
  h.setDirectMessages([live, expiredWithMedia], "owner", "member");
  h.seedZsetEntry("chat:expiring", expired.expiresAt, JSON.stringify({ chatKey: "chat:owner--member:messages", messageId: expired.id, raw: JSON.stringify(expiredWithMedia) }));

  const result = await cronRun();
  assert.equal(result.status, 200);
  assert.equal(result.data.deleted, 1);
  assert.equal(result.data.queuedMedia, 1);
  assert.deepEqual(h.blobCalls, [], "expiry must not delete a file before committing the message removal");
  const jobs = h.getZset("media:cleanup");
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].value.url, blobUrl);
  assert.equal(jobs[0].value.chatKey, "chat:owner--member:messages");
  assert.deepEqual(h.getDirectMessages().map(message => message.id), ["keep-me"], "only the expired message is removed");
  assert.deepEqual(h.getZset("chat:expiring"), [], "expiry index entry is consumed");
  const processed = await maintenanceRun();
  assert.equal(processed.status, 200);
  assert.equal(processed.data.deleted, 1);
  assert.equal(processed.data.failed, 0);
  assert.deepEqual(h.blobCalls, [blobUrl]);
  assert.deepEqual(h.getZset("media:cleanup"), []);
  assert.equal((await maintenanceRun()).data.deleted, 0, "completed job must not run twice");
});

test("cron cleanup: reconciles entries whose message was edited to expire later", async () => {
  h.reset();
  const live = { id: "resched", senderId: "owner", text: "extended", timestamp: 1000, receiverId: "member", expiresAt: Date.now() + 3600_000 };
  h.setDirectMessages([live], "owner", "member");
  const staleEntry = JSON.stringify({ chatKey: "chat:owner--member:messages", messageId: "resched", raw: JSON.stringify({ ...live, text: "old", expiresAt: Date.now() - 1000 }) });
  h.seedZsetEntry("chat:expiring", Date.now() - 1000, staleEntry);

  const result = await cronRun();
  assert.equal(result.status, 200);
  assert.equal(result.data.deleted, 0);
  assert.deepEqual(h.getDirectMessages().map(message => message.id), ["resched"], "live message must survive");
  const index = h.getZset("chat:expiring");
  assert.equal(index.length, 1);
  assert.ok(index[0].score > Date.now(), "entry rescheduled to the message's current expiry");
});

test("cron cleanup: corrupt entries are pruned and maintenance retains failed Blob jobs for retry", async () => {
  h.reset();
  h.seedZsetEntry("chat:expiring", 1, "not-json-at-all");
  const first = await cronRun();
  assert.equal(first.status, 200);
  assert.deepEqual(h.getZset("chat:expiring"), []);

  h.reset();
  const expired = { id: "blob-fail", senderId: "owner", text: "x", timestamp: 1, receiverId: "member", expiresAt: Date.now() - 10, mediaUrl: "https://bucket.public.blob.vercel-storage.com/z.png" };
  h.setDirectMessages([expired], "owner", "member");
  h.seedZsetEntry("chat:expiring", expired.expiresAt, JSON.stringify({ chatKey: "chat:owner--member:messages", messageId: "blob-fail", raw: JSON.stringify(expired) }));
  h.setBlobFailure(true);
  const failing = await cronRun();
  assert.equal(failing.status, 200);
  assert.equal(failing.data.deleted, 1);
  assert.equal(failing.data.queuedMedia, 1);
  assert.deepEqual(h.getDirectMessages(), [], "expired message must remain removed even when Blob is unavailable");
  assert.deepEqual(h.blobCalls, []);
  const pending=h.getZset("media:cleanup");
  assert.equal(pending.length, 1);
  const failed = await maintenanceRun();
  assert.equal(failed.status, 200);
  assert.equal(failed.data.failed, 1);
  assert.equal(failed.data.deleted, 0);
  assert.deepEqual(h.getZset("media:cleanup"), pending, "failed storage deletion remains durably queued");
  h.setBlobFailure(false);
  const retried = await maintenanceRun();
  assert.equal(retried.data.deleted, 1);
  assert.equal(retried.data.failed, 0);
  assert.deepEqual(h.getZset("media:cleanup"), []);
  assert.deepEqual(h.blobCalls, [expired.mediaUrl, expired.mediaUrl], "storage deletion retried exactly once");
});

// ---------------------------------------------------------------- community
test("community create: unions group members and rejects non-admins and already-linked groups", async () => {
  h.reset({ session: null });
  assert.equal((await call(communityCreate, { name: "Org" })).status, 401);
  h.reset();
  assert.equal((await call(communityCreate, { name: "x" })).status, 400, "name below 2 characters");
  assert.equal((await call(communityCreate, { name: "Org", groupIds: ["missing"] })).status, 404);
  h.setGroup({ ...h.getGroup(), memberIds: ["owner", "member"], adminIds: ["admin"], creatorId: "admin" });
  assert.equal((await call(communityCreate, { name: "Org", groupIds: ["g1"] })).status, 403, "caller must administer the group");
  h.reset();
  h.setGroup({ ...h.getGroup(), communityId: "other-community" });
  assert.equal((await call(communityCreate, { name: "Org", groupIds: ["g1"] })).status, 409, "group already belongs to a community");
  h.reset();

  const created = await call(communityCreate, { name: "Org", description: "All teams", groupIds: ["g1"] });
  assert.equal(created.status, 201);
  const community = created.data.community;
  assert.ok(community.memberIds.includes("owner") && community.memberIds.includes("member"), "group members join the community");
  assert.equal(h.getGroup().communityId, community.id);
  assert.ok(h.getSetMembers("user:member:communities").includes(community.id));
});

test("community mutations: invite, accept, decline, remove and owner protection", async () => {
  h.reset();
  const created = await call(communityCreate, { name: "Org" });
  const communityId = created.data.community.id;
  const ctx = { params: Promise.resolve({ communityId }) };
  const post = async payload => status(await communityMutate.POST(h.request(payload), ctx));

  assert.equal((await post({ action: "inviteMember", memberId: "ghost" })).status, 404, "unknown invitee");
  assert.equal((await post({ action: "inviteMember", memberId: "member" })).status, 200);
  assert.ok(h.getSetMembers(`community:${communityId}:invites`).includes("member"));
  assert.ok(h.getSetMembers("user:member:community-invites").includes(communityId));

  h.setSession("member");
  assert.equal((await post({ action: "addGroup", groupId: "g1" })).status, 403, "plain members cannot administer");
  assert.equal((await post({ action: "acceptInvite" })).status, 200);
  assert.equal((await post({ action: "acceptInvite" })).status, 404, "accepting twice finds no pending invite");

  h.setSession("owner");
  assert.equal((await post({ action: "removeMember", memberId: "owner" })).status, 400, "owner cannot be removed directly");
  assert.equal((await post({ action: "removeMember", memberId: "member" })).status, 200);
  assert.ok(!h.getSetMembers("user:member:communities").includes(communityId));
});

test("community admins can add a user directly and keep both membership indexes in sync", async () => {
  h.reset();
  const created = await call(communityCreate, { name: "Org" });
  const communityId = created.data.community.id;
  const ctx = { params: Promise.resolve({ communityId }) };
  const post = async payload => status(await communityMutate.POST(h.request(payload), ctx));

  const added = await post({ action: "addMember", memberId: "member" });
  assert.equal(added.status, 200);
  assert.ok(added.data.community.memberIds.includes("member"));
  assert.ok(h.getSetMembers("user:member:communities").includes(communityId));
  const ownerListing = await status(await communityCreate.GET());
  assert.equal(ownerListing.data.communities[0].isAdmin, true);
  h.setSession("member");
  const memberListing = await status(await communityCreate.GET());
  assert.equal(memberListing.data.communities[0].isAdmin, false);
  h.setSession("owner");

  assert.equal((await post({ action: "addMember", memberId: "member" })).status, 409);
  assert.equal((await post({ action: "addMember", memberId: "unknown-user" })).status, 404);

  await post({ action: "inviteMember", memberId: "other" });
  const addedInvitee = await post({ action: "addMember", memberId: "other" });
  assert.equal(addedInvitee.status, 200);
  assert.ok(!h.getSetMembers("community:" + communityId + ":invites").includes("other"));
  assert.ok(!h.getSetMembers("user:other:community-invites").includes(communityId));

  h.setSession("member");
  assert.equal((await post({ action: "addMember", memberId: "other" })).status, 403, "ordinary members cannot add community members");
});

test("community admins can add a member by case-insensitive email address", async () => {
  h.reset();
  h.setUser("email-member", { name: "Email Member", email: "admin@yopmail.com" });
  h.seedKv("user:email:admin@yopmail.com", "email-member");
  const created = await call(communityCreate, { name: "Email community" });
  const communityId = created.data.community.id;
  const ctx = { params: Promise.resolve({ communityId }) };
  const added = await status(await communityMutate.POST(h.request({
    action: "addMember",
    memberId: "ADMIN@YOPMAIL.COM",
  }), ctx));
  assert.equal(added.status, 200);
  assert.ok(added.data.community.memberIds.includes("email-member"));
  assert.ok(h.getSetMembers("user:email-member:communities").includes(communityId));
});

test("community mutations: declines are idempotent on both invitation indexes", async () => {
  h.reset();
  const created = await call(communityCreate, { name: "Org" });
  const ctx = { params: Promise.resolve({ communityId: created.data.community.id }) };
  const post = async payload => status(await communityMutate.POST(h.request(payload), ctx));
  await post({ action: "inviteMember", memberId: "member" });
  h.setSession("member");
  assert.equal((await post({ action: "declineInvite" })).status, 200);
  assert.deepEqual(h.getSetMembers(`community:${created.data.community.id}:invites`), []);
  assert.deepEqual(h.getSetMembers("user:member:community-invites"), []);
  // Current contract: declining without a pending invitation surfaces as 404,
  // even though the underlying index removal is idempotent.
  assert.equal((await post({ action: "declineInvite" })).status, 404);
});

test("community mutations: CAS conflicts surface as 409 and updates succeed when free", async () => {
  h.reset();
  const created = await call(communityCreate, { name: "Org" });
  const ctx = { params: Promise.resolve({ communityId: created.data.community.id }) };
  h.forceRedisConflicts(4);
  const conflict = await status(await communityMutate.POST(h.request({ action: "update", name: "Renamed" }), ctx));
  assert.equal(conflict.status, 409);
  h.forceRedisConflicts(0);
  const updated = await status(await communityMutate.POST(h.request({ action: "update", name: "Renamed", description: "New" }), ctx));
  assert.equal(updated.status, 200);
  assert.equal(updated.data.community.name, "Renamed");
});

test("community mutations: leaving as the last member deletes the community and unlinks groups", async () => {
  h.reset();
  // A community whose only member is the creator (no groups, so no member union).
  const solo = await call(communityCreate, { name: "Solo" });
  const soloCtx = { params: Promise.resolve({ communityId: solo.data.community.id }) };
  const soloLeave = await status(await communityMutate.POST(h.request({ action: "leave" }), soloCtx));
  assert.equal(soloLeave.status, 200);
  assert.equal(soloLeave.data.deleted, true);
  assert.equal(h.getKv(`community:${solo.data.community.id}`), null);
  assert.deepEqual(h.getSetMembers("user:owner:communities"), []);

  // With a group whose only member is the owner, leaving also unlinks the group.
  h.setGroup({ ...h.getGroup(), memberIds: ["owner"] });
  const linked = await call(communityCreate, { name: "Linked", groupIds: ["g1"] });
  const linkedCtx = { params: Promise.resolve({ communityId: linked.data.community.id }) };
  const linkedLeave = await status(await communityMutate.POST(h.request({ action: "leave" }), linkedCtx));
  assert.equal(linkedLeave.data.deleted, true);
  assert.equal(h.getGroup().communityId, undefined, "group link removed on delete");
});

test("community mutations: a non-final leave transfers ownership to the next member", async () => {
  h.reset();
  const created = await call(communityCreate, { name: "Org", groupIds: ["g1"] });
  const ctx = { params: Promise.resolve({ communityId: created.data.community.id }) };
  const leave = await status(await communityMutate.POST(h.request({ action: "leave" }), ctx));
  assert.equal(leave.status, 200);
  assert.equal(leave.data.deleted, false, "other members remain");
  assert.equal(leave.data.community.ownerId, "admin", "ownership moves to the next remaining member");
});

test("community delete: owner removes indexes, invitations and group links atomically", async () => {
  h.reset();
  const created = await call(communityCreate, { name: "Workspace", groupIds: ["g1"] });
  const communityId = created.data.community.id;
  const ctx = { params: Promise.resolve({ communityId }) };
  const post = async payload => status(await communityMutate.POST(h.request(payload), ctx));
  await post({ action: "inviteMember", memberId: "other" });

  h.setSession("member");
  assert.equal((await post({ action: "delete" })).status, 403, "members cannot delete a community they do not own");
  h.setSession("owner");
  const deleted = await post({ action: "delete" });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.deleted, true);
  assert.equal(h.getKv(`community:${communityId}`), null);
  assert.ok(!h.getSetMembers("user:owner:communities").includes(communityId));
  assert.ok(!h.getSetMembers("user:member:communities").includes(communityId));
  assert.ok(!h.getSetMembers("user:other:community-invites").includes(communityId));
  assert.deepEqual(h.getSetMembers(`community:${communityId}:invites`), []);
  assert.equal(h.getGroup().communityId, undefined, "the group survives but is unlinked");
});

test("community listing marks the owner separately from community admins", async () => {
  h.reset();
  const created = await call(communityCreate, { name: "Owned" });
  const ownerListing = await status(await communityCreate.GET());
  assert.equal(ownerListing.data.communities[0].isOwner, true);
  assert.equal(ownerListing.data.communities[0].isAdmin, true);
  const memberAdded = await status(await communityMutate.POST(h.request({ action: "addMember", memberId: "member" }), { params: Promise.resolve({ communityId: created.data.community.id }) }));
  assert.equal(memberAdded.status, 200);
  h.setSession("member");
  const memberListing = await status(await communityCreate.GET());
  assert.equal(memberListing.data.communities[0].isOwner, false);
  assert.equal(memberListing.data.communities[0].isAdmin, false);
});

const notificationInbox = h.loadRoute("src/app/api/community/notifications/route.ts");
function seedNotification(userId, overrides = {}) {
  const message = { id: "notification-1", senderId: "system", receiverId: "group--g1", senderName: "Community (Team)", text: "Release", timestamp: Date.now(), communityId: "c1", ...overrides };
  const receipt = JSON.stringify(message);
  h.seedZsetEntry("user:"+userId+":community-notifications", message.timestamp, receipt);
  return receipt;
}
test("community notifications: authenticated read, retry before ACK, idempotent ACK and user isolation", async () => {
  h.reset({session:null});
  assert.equal((await notificationInbox.GET()).status,401);
  assert.equal((await notificationInbox.POST(h.request({receipts:["x"]}))).status,401);
  h.reset({group:{communityId:"c1",memberIds:["owner","member"]}});
  h.seedKv("community:c1",{id:"c1",memberIds:["owner","member"]});
  const receipt = seedNotification("owner");
  seedNotification("member");
  const first = await status(await notificationInbox.GET());
  assert.equal(first.status,200);
  assert.equal(first.data.notifications.length,1);
  assert.equal(first.data.notifications[0].receipt,receipt);
  assert.equal((await status(await notificationInbox.GET())).data.notifications.length,1);
  assert.equal((await notificationInbox.POST(h.request({receipts:[receipt]}))).status,200);
  assert.equal((await notificationInbox.POST(h.request({receipts:[receipt]}))).status,200);
  assert.equal((await status(await notificationInbox.GET())).data.notifications.length,0);
  h.setSession("member");
  assert.equal((await status(await notificationInbox.GET())).data.notifications.length,1);
});
test("community notifications: muted, corrupt preference and revoked membership suppress queued alerts", async () => {
  for (const preference of [{notifications:"muted"}, "invalid-json"]) {
    h.reset({group:{communityId:"c1",memberIds:["owner","member"]}});
  h.seedKv("community:c1",{id:"c1",memberIds:["owner","member"]});
    seedNotification("owner");
    h.seedKv("user:owner:group-preferences:g1",preference);
    assert.equal((await status(await notificationInbox.GET())).data.notifications.length,0);
    assert.equal(h.getZset("user:owner:community-notifications").length,0);
  }
  h.reset({group:{communityId:"other",memberIds:["owner"]}});
  seedNotification("owner");
  assert.equal((await status(await notificationInbox.GET())).data.notifications.length,0);
  h.reset({group:{communityId:"c1",memberIds:["member"]}});
  seedNotification("owner");
  assert.equal((await status(await notificationInbox.GET())).data.notifications.length,0);
});
test("community notifications: invalid acknowledgement is rejected without deleting queue", async () => {
  h.reset({group:{communityId:"c1",memberIds:["owner"]}});
  seedNotification("owner");
  assert.equal((await notificationInbox.POST(h.request({receipts:[]}))).status,400);
  assert.equal((await notificationInbox.POST(h.request({receipts:Array(51).fill("x")}))).status,400);
  assert.equal(h.getZset("user:owner:community-notifications").length,1);
});

test("community notifications: age retention and community revocation never erase unread counters", async () => {
  h.reset({group:{communityId:"c1",memberIds:["owner","member"]}});
  h.seedKv("community:c1",{id:"c1",memberIds:["owner","member"]});
  h.seedHash("user:owner:unread",{"group--g1":3});
  seedNotification("owner",{id:"old",timestamp:Date.now()-31*86400000});
  seedNotification("owner",{id:"fresh"});
  const first=await status(await notificationInbox.GET());
  assert.equal(first.status,200);
  assert.deepEqual(first.data.notifications.map(row=>row.message.id),["fresh"]);
  assert.equal(Number(first.data.unreadCounts["group--g1"]),3);
  h.seedKv("community:c1",{id:"c1",memberIds:["member"]});
  const revoked=await status(await notificationInbox.GET());
  assert.equal(revoked.status,200);
  assert.equal(revoked.data.notifications.length,0);
  assert.equal(Number(revoked.data.unreadCounts["group--g1"]),3);
});

test("Redis harness score deletion follows inclusive, exclusive and infinite bounds", async () => {
  h.reset();
  for (const score of [-10,0,10,20]) h.seedZsetEntry("qa:score-range",score,String(score));
  assert.equal(await h.db.zremrangebyscore("qa:score-range","-inf","(0"),1);
  assert.deepEqual(await h.db.zrange("qa:score-range",0,-1),["0","10","20"]);
  assert.equal(await h.db.zremrangebyscore("qa:score-range",10,"+inf"),2);
  assert.deepEqual(await h.db.zrange("qa:score-range",0,-1),["0"]);
});

test("community notifications: full page uses one authorization pipeline and removes all muted alerts", async () => {
  h.reset({group:{communityId:"c1",memberIds:["owner","member"]}});
  h.seedKv("community:c1",{id:"c1",memberIds:["owner","member"]});
  for(let i=0;i<50;i++) seedNotification("owner",{id:"page-"+i});
  const original=h.db.pipeline;
  let pipelines=0;
  h.db.pipeline=function(...args){pipelines++;return original.apply(this,args);};
  try {
    const result=await status(await notificationInbox.GET());
    assert.equal(result.status,200);
    assert.equal(result.data.notifications.length,50);
    assert.equal(pipelines,1);
    h.seedKv("user:owner:group-preferences:g1",{notifications:"muted"});
    const muted=await status(await notificationInbox.GET());
    assert.equal(muted.status,200);
    assert.equal(muted.data.notifications.length,0);
    assert.equal(h.getZset("user:owner:community-notifications").length,0);
  } finally {h.db.pipeline=original;}
});


test("community notification inbox suppresses reserved group plaintext without resetting unread counts",async()=>{
  h.reset({group:{communityId:"c1",memberIds:["owner","member"]}});
  h.seedKv("community:c1",{id:"c1",memberIds:["owner","member"]});
  const {conversationPolicyKey}=h.loadRoute("src/lib/e2ee/conversation-policy.ts");
  h.seedKv(conversationPolicyKey("group--g1"),"reserved");
  h.seedHash("user:owner:unread",{"group--g1":2});
  seedNotification("owner");
  const result=await status(await notificationInbox.GET());
  assert.equal(result.status,200);
  assert.deepEqual(result.data.notifications,[]);
  assert.equal(result.data.unreadCounts["group--g1"],2);
  assert.equal(h.getZset("user:owner:community-notifications").length,0);
  h.setSession("owner","Owner",{mfaPending:true});
  assert.equal((await notificationInbox.GET()).status,401);
  assert.equal((await notificationInbox.POST(h.request({receipts:["fixture"]}))).status,401);
});
