const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const h = require("./helpers/group-api-harness.cjs");
const { validateCommunityRequestId, COMMUNITY_RETRY_WINDOW_MS, COMMUNITY_REQUEST_TTL_SECONDS } = h.loadRoute("src/lib/community-request-id.ts");
const announcements = h.loadRoute("src/app/api/community/[communityId]/announcements/route.ts");
const features = h.loadRoute("src/app/api/community/[communityId]/features/route.ts");
const suffix = "a".repeat(21);
const requestId = at => "v1-" + at + "-" + suffix;

test("community retry IDs: strict format, boundary expiry, future skew and longer storage retention", () => {
  const now = 1800000000000;
  assert.equal(validateCommunityRequestId(requestId(now), now), "valid");
  assert.equal(validateCommunityRequestId(requestId(now - COMMUNITY_RETRY_WINDOW_MS + 1), now), "valid");
  assert.equal(validateCommunityRequestId(requestId(now - COMMUNITY_RETRY_WINDOW_MS), now), "expired");
  assert.equal(validateCommunityRequestId(requestId(now + 300000), now), "valid");
  assert.equal(validateCommunityRequestId(requestId(now + 300001), now), "invalid");
  for (const id of ["legacy-id", "v1-123-abc", requestId(now) + "!", "v1-" + now + "-short"]) {
    assert.equal(validateCommunityRequestId(id, now), "invalid");
  }
  assert.ok(COMMUNITY_REQUEST_TTL_SECONDS * 1000 > COMMUNITY_RETRY_WINDOW_MS + 300000);
  for (const route of ["features", "announcements"]) {
    const source = fs.readFileSync(path.join(__dirname, "../src/app/api/community/[communityId]/", route, "route.ts"), "utf8");
    assert.ok(source.includes('"EX", ' + COMMUNITY_REQUEST_TTL_SECONDS), route + " must retain dedupe keys beyond the accepted retry window");
  }
});

test("community write APIs reject expired IDs without recreating an activity", async () => {
  h.reset();
  h.seedKv("community:c1", { id:"c1", name:"QA", groupIds:[], memberIds:["owner"], adminIds:["owner"], ownerId:"owner", announcements:[] });
  const expired = requestId(Date.now() - COMMUNITY_RETRY_WINDOW_MS - 1000);
  const context = { params: Promise.resolve({communityId:"c1"}) };
  for (const [route,payload] of [
    [announcements,{text:"An expired announcement",requestId:expired}],
    [features,{action:"createPoll",question:"An expired poll?",options:["A","B"],requestId:expired}],
    [features,{action:"createEvent",title:"An expired event",startsAt:Date.now()+3600000,requestId:expired}],
  ]) {
    const response = await route.POST(h.request(payload),context);
    assert.equal(response.status,409);
    assert.match((await response.json()).message,/expired/i);
  }
  assert.deepEqual(JSON.parse(h.getKv("community:c1")).announcements,[]);
  assert.equal(h.getKv("community:c1:features"),null);
  assert.equal(h.pusherEvents.length,0);
});

test("community event retries return prior successful result even after its start time", async () => {
  const {createHash} = require("node:crypto");
  h.reset();
  h.seedKv("community:c1", {id:"c1",name:"QA",groupIds:[],memberIds:["owner"],adminIds:["owner"],ownerId:"owner"});
  const id = requestId(Date.now());
  const input = {action:"createEvent",title:"Past event",startsAt:Date.now()-1000};
  const result = {id:"event-existing",title:input.title,startsAt:input.startsAt};
  const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  h.seedKv("community:c1:feature-request:owner:"+id,{fingerprint,result});
  const context = {params:Promise.resolve({communityId:"c1"})};
  const response = await features.POST(h.request({...input,requestId:id}),context);
  assert.equal(response.status,200);
  assert.deepEqual((await response.json()).result,result);
  const conflict = await features.POST(h.request({...input,title:"Changed title",requestId:id}),context);
  assert.equal(conflict.status,409);
});
