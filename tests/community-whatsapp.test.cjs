const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/group-api-harness.cjs");

const create = h.loadRoute("src/app/api/community/route.ts");
const mutate = h.loadRoute("src/app/api/community/[communityId]/route.ts");
const announcements = h.loadRoute("src/app/api/community/[communityId]/announcements/route.ts");
const status = async response => ({ status: response.status, data: await response.json() });
const postCommunity = async (communityId, payload) => status(await mutate.POST(
  h.request(payload), { params: Promise.resolve({ communityId }) }
));
const postAnnouncement = async (communityId, payload) => status(await announcements.POST(
  h.request(payload), { params: Promise.resolve({ communityId }) }
));

test("community: creates WhatsApp-style announcement feed and indexes community globally", async () => {
  h.reset();
  const created = await status(await create.POST(h.request({ name: "Product", description: "Product teams" })));
  assert.equal(created.status, 201);
  const id = created.data.community.id;
  assert.ok(h.getSetMembers("communities").includes(id));
  const empty = await status(await announcements.GET(new Request("http://localhost"), { params: Promise.resolve({ communityId: id }) }));
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data.announcements, []);
});

test("community: only admins post announcements; members can read them", async () => {
  h.reset();
  const created = await status(await create.POST(h.request({ name: "Product" })));
  const id = created.data.community.id;
  assert.equal((await postCommunity(id, { action: "addMember", memberId: "member" })).status, 200);

  h.setSession("member");
  assert.equal((await postAnnouncement(id, { text: "Release notes" })).status, 403);
  assert.equal((await status(await announcements.GET(new Request("http://localhost"), { params: Promise.resolve({ communityId: id }) }))).status, 200);

  h.setSession("owner");
  assert.equal((await postCommunity(id, { action: "promoteAdmin", memberId: "member" })).status, 200);
  h.setSession("member", "Member");
  const posted = await postAnnouncement(id, { text: "  Release notes are ready  " });
  assert.equal(posted.status, 201);
  assert.equal(posted.data.announcement.text, "Release notes are ready");
  const listed = await status(await announcements.GET(new Request("http://localhost"), { params: Promise.resolve({ communityId: id }) }));
  assert.equal(listed.data.announcements.length, 1);
  assert.equal(listed.data.announcements[0].authorId, "member");
});

test("community: only owner can manage admins and owner cannot be demoted", async () => {
  h.reset();
  const created = await status(await create.POST(h.request({ name: "Design" })));
  const id = created.data.community.id;
  await postCommunity(id, { action: "addMember", memberId: "member" });
  h.setSession("member");
  assert.equal((await postCommunity(id, { action: "promoteAdmin", memberId: "member" })).status, 403);
  h.setSession("owner");
  assert.equal((await postCommunity(id, { action: "demoteAdmin", memberId: "owner" })).status, 400);
  assert.equal((await postCommunity(id, { action: "promoteAdmin", memberId: "member" })).status, 200);
  assert.equal((await postCommunity(id, { action: "demoteAdmin", memberId: "member" })).status, 200);
});

test("community: announcements reject invalid and oversized payloads", async () => {
  h.reset();
  const created = await status(await create.POST(h.request({ name: "Security" })));
  const id = created.data.community.id;
  assert.equal((await postAnnouncement(id, { text: " " })).status, 400);
  assert.equal((await postAnnouncement(id, { text: "x".repeat(2001) })).status, 400);
  h.setSession("other");
  assert.equal((await postAnnouncement(id, { text: "Unauthorized" })).status, 403);
});


test("community: linking a group atomically syncs all current members and rejects stale writers", async () => {
  h.reset();
  const created = await status(await create.POST(h.request({ name: "Workspace", groupIds: ["g1"] })));
  assert.equal(created.status, 201);
  const id = created.data.community.id;
  assert.equal(h.getGroup("g1").communityId, id);
  for (const memberId of ["owner", "admin", "member", "other"]) {
    assert.ok(h.getSetMembers(`user:${memberId}:communities`).includes(id));
  }

  h.reset();
  h.forceRedisConflicts(1);
  const conflict = await status(await create.POST(h.request({ name: "Stale workspace" })));
  assert.equal(conflict.status, 409);
  assert.equal(h.getSetMembers("communities").length, 0);
});

test("community: duplicate group selections are rejected before persistence", async () => {
  h.reset();
  const response = await status(await create.POST(h.request({ name: "Duplicate links", groupIds: ["g1", "g1"] })));
  assert.equal(response.status, 400);
  assert.equal(h.getSetMembers("communities").length, 0);
});

test("community overview retains announcements and linked chats and exposes six dedicated sections", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(path.join(__dirname, "../src/components/Chat/WhatsAppCommunities.tsx"), "utf8");
  for (const [id,label] of [["home","Overview"],["announcements","Announcements"],["groups","Groups"],["polls","Polls"],["events","Events"],["members","Members"]]) {
    assert.ok(source.includes('id:"'+id+'",label:"'+label+'"'), label+" navigation must be present");
  }
  assert.match(source, /activeTab === "home" \|\| activeTab === "announcements"/);
  assert.match(source, /activeTab === "home" \|\| activeTab === "groups"/);
  assert.match(source, /section=\{activeTab\}/);
  assert.match(source, /aria-current=/);
  assert.match(source, /Group chats in this community/);
  assert.match(source, /Open group chat/);
  assert.match(source, /Community announcements/);
  const panel = fs.readFileSync(path.join(__dirname, "../src/components/Chat/GroupFeaturesPanel.tsx"), "utf8");
  assert.match(panel, /if \(embedded\) return isOpen/);
  assert.ok(panel.includes('section !== "events"'));
  assert.ok(panel.includes('section !== "polls"'));
  assert.match(panel, /featureFeeds\.subscribe/);
});


test("community legacy broadcasts and feature routes reject reserved destinations including reservation races",async()=>{
  const features=h.loadRoute("src/app/api/community/[communityId]/features/route.ts");
  const {conversationPolicyKey}=h.loadRoute("src/lib/e2ee/conversation-policy.ts");
  const policy=conversationPolicyKey("group--g2");
  const ctx={params:Promise.resolve({communityId:"c1"})};
  for(const scenario of ["reserved","race","mfa"]){
    for(const kind of ["announcement","feature"]){
      h.reset({group:{communityId:"c1",memberIds:["owner","member"]}});
      h.setGroup({id:"g2",communityId:"c1",creatorId:"owner",memberIds:["owner","member"],adminIds:["owner"]},"g2");
      const community={id:"c1",ownerId:"owner",adminIds:["owner"],memberIds:["owner","member"],groupIds:["g1","g2"],announcements:[]};
      h.seedKv("community:c1",community);
      if(scenario==="reserved")h.seedKv(policy,"reserved");
      if(scenario==="mfa")h.setSession("owner","Owner",{mfaPending:true});
      if(scenario==="race")h.setScriptRaceHook(script=>{if(script.includes("community-announcement-cas-v1")||script.includes("local dedupeIndex"))h.seedKv(policy,"reserved");});
      const route=kind==="announcement"?announcements:features;
      const payload=kind==="announcement"?{text:"Release"}:{action:"createPoll",question:"Choose roadmap?",options:["A","B"]};
      const result=await route.POST(h.request(payload),ctx);
      assert.equal(result.status,scenario==="mfa"?401:409,scenario+" "+kind);
      assert.deepEqual(JSON.parse(JSON.stringify(community)),JSON.parse(typeof (await h.db.get("community:c1"))==="string"?await h.db.get("community:c1"):JSON.stringify(await h.db.get("community:c1"))));
      assert.equal(h.getMessages().length,0);
      assert.equal(h.getMessages("g2").length,0);
      assert.equal(h.pusherEvents.length,0);
    }
  }
  h.reset();h.seedKv("community:c1",{id:"c1",ownerId:"owner",memberIds:["owner"],groupIds:["g2"],announcements:[]});h.seedKv(policy,"reserved");
  assert.equal((await announcements.GET(new Request("http://localhost"),ctx)).status,409);
  assert.equal((await features.GET(new Request("http://localhost"),ctx)).status,409);
});


test("community membership and linkage cannot bypass a reserved group, including commit races",async()=>{
  const {conversationPolicyKey}=h.loadRoute("src/lib/e2ee/conversation-policy.ts");
  const policy=conversationPolicyKey("group--g1");
  const createGroup=h.loadRoute("src/app/api/community/[communityId]/groups/route.ts");
  for(const scenario of ["reserved","race","mfa"]){
    for(const action of ["removeGroup","delete","addMember","createGroup"]){
      h.reset({group:{communityId:"c1",memberIds:["owner"],adminIds:["owner"],creatorId:"owner"}});
      h.seedKv("community:c1",{id:"c1",name:"Fixture",ownerId:"owner",memberIds:["owner"],adminIds:["owner"],groupIds:["g1"],announcements:[{text:"historical"}]});
      if(scenario==="reserved")h.seedKv(policy,"reserved");
      if(scenario==="mfa")h.setSession("owner","Owner",{mfaPending:true});
      if(scenario==="race")h.setScriptRaceHook(script=>{if(script.includes("community-mutation-policy-v1")||script.includes("create-community-group-cas-v1"))h.seedKv(policy,"reserved");});
      const response=action==="createGroup"?await createGroup.POST(h.request({name:"New group"}),{params:Promise.resolve({communityId:"c1"})}):await mutate.POST(h.request({action,groupId:"g1",memberId:"member"}),{params:Promise.resolve({communityId:"c1"})});
      assert.equal(response.status,scenario==="mfa"?401:409,scenario+" "+action);
      assert.equal(h.getGroup().communityId,"c1");
      const raw=await h.db.get("community:c1");
      const community=typeof raw==="string"?JSON.parse(raw):raw;
      assert.deepEqual(community.groupIds,["g1"]);
      assert.deepEqual(community.memberIds,["owner"]);
      assert.equal(h.pusherEvents.length,0);
    }
  }
  for(const scenario of ["reserved","race"]){
    h.reset();
    if(scenario==="reserved")h.seedKv(policy,"reserved");
    else h.setScriptRaceHook(script=>{if(script.includes("create-community-cas-v1"))h.seedKv(policy,"reserved");});
    assert.equal((await create.POST(h.request({name:"New community",groupIds:["g1"]}))).status,409);
    assert.equal(h.getGroup().communityId,undefined);
  }
});

test("community list removes reserved plaintext and invitation announcement previews",async()=>{
  h.reset({group:{communityId:"c1",memberIds:["owner"]}});
  h.seedKv("community:c1",{id:"c1",ownerId:"owner",memberIds:["owner"],adminIds:["owner"],groupIds:["g1"],announcements:[{text:"hidden"}]});
  h.seedKv("community:c2",{id:"c2",ownerId:"other",memberIds:["other"],groupIds:[],announcements:[{text:"invite secret"}]});
  h.seedSet("user:owner:communities",["c1","c2"]);
  h.seedSet("user:owner:community-invites",["c2"]);
  h.seedKv(h.loadRoute("src/lib/e2ee/conversation-policy.ts").conversationPolicyKey("group--g1"),"reserved");
  const result=await status(await create.GET());
  assert.equal(result.status,200);
  assert.equal(result.data.communities.length,1);
  assert.equal(result.data.communities[0].legacyBlocked,true);
  assert.deepEqual(result.data.communities[0].announcements,[]);
  assert.deepEqual(result.data.invites[0].announcements,[]);
});
