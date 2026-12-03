const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { chromium } = require("playwright");
const { validateStagingOrigin, prepareBrowserContext } = require("./staging-target.cjs");
const base = validateStagingOrigin();
const communityId = process.env.CHATAPP_TEST_COMMUNITY_ID;
const firstGroupId = process.env.CHATAPP_TEST_GROUP_ID;
const configuredSecondGroupId = process.env.CHATAPP_TEST_SECOND_GROUP_ID;
const required = key => { assert.ok(process.env[key], "Missing staging setting: "+key); return process.env[key]; };
const requestId = () => "v1-"+Date.now()+"-"+randomUUID();
const api = async (page,path,expected=200,data) => {
  const response = await page.request.fetch(base+path, data === undefined ? {method:"GET"} : {method:"POST",data});
  assert.equal(response.status(),expected,path+" unexpected HTTP "+response.status());
  return response.json();
};
async function login(browser, role) {
  const context = await browser.newContext();
  await prepareBrowserContext(context, base);
  const page = await context.newPage();
  await page.goto(base+"/login",{waitUntil:"networkidle"});
  assert.equal(new URL(page.url()).origin, base, "Refusing to enter credentials after a cross-origin redirect");
  await page.locator("#login-email").fill(required("CHATAPP_TEST_"+role+"_EMAIL"));
  await page.locator("#login-password").fill(required("CHATAPP_TEST_"+role+"_PASSWORD"));
  await page.getByRole("button",{name:"Sign In with Password",exact:true}).click();
  await page.waitForURL(url=>url.origin===base && url.pathname.startsWith("/dashboard"),{timeout:30000});
  const session = await api(page,"/api/auth/session");
  assert.ok(session.user?.id && !session.user.mfaPending,role+" must be fully authenticated");
  return {page,id:session.user.id};
}
async function openPollComposer(page, name, question) {
  await page.goto(base+"/dashboard/communities",{waitUntil:"domcontentloaded"});
  await page.locator("aside button").filter({hasText:name}).first().click();
  await page.getByRole("button",{name:"Polls & events",exact:true}).click();
  await page.getByPlaceholder("Ask a question",{exact:true}).fill(question);
  await page.getByPlaceholder("Option 1",{exact:true}).fill("Choice Alpha");
  await page.getByPlaceholder("Option 2",{exact:true}).fill("Choice Beta");
}
async function openCard(page, groupId, featureId) {
  await page.goto(base+"/dashboard/chats/group--"+encodeURIComponent(groupId),{waitUntil:"domcontentloaded"});
  const card = page.locator("[data-feature-id="+JSON.stringify(featureId)+"]");
  await card.waitFor({state:"visible",timeout:30000});
  return card;
}
async function main() {
  assert.equal(process.env.CHATAPP_STAGING_CONFIRMATION,"staging-only");
  assert.equal(new URL(base).protocol,"https:");
  assert.notEqual(new URL(base).hostname,"chatplus-delta.vercel.app");
  assert.ok(!/^(main|production)$/i.test(process.env.GITHUB_REF_NAME||""));
  assert.ok(communityId && firstGroupId,"Configure the dedicated staging community and first fixture group.");
  assert.ok(!configuredSecondGroupId || firstGroupId !== configuredSecondGroupId,"Fixture groups must be distinct.");
  const browser = await chromium.launch({headless:true,args:["--no-sandbox"]});
  try {
    const admin = await login(browser,"ADMIN");
    const member = await login(browser,"MEMBER");
    const outsider = await login(browser,"OUTSIDER");
    assert.equal(new Set([admin.id,member.id,outsider.id]).size,3);
    const endpoint = "/api/community/"+encodeURIComponent(communityId)+"/features";
    const listing = await api(admin.page,"/api/community");
    const community = listing.communities.find(c=>c.id===communityId);
    assert.ok(community?.isAdmin,"Fixture admin must administer this community");
    assert.ok(community.memberIds.includes(member.id) && !community.memberIds.includes(outsider.id));
    assert.ok(community.groupIds.includes(firstGroupId),"The first fixture group must already be linked");
    assert.ok(community.groupIds.length <= 2,"Refusing to broadcast to a community with unexpected extra groups");
    const firstMembers = await api(admin.page,"/api/group/"+encodeURIComponent(firstGroupId)+"/members");
    assert.ok(firstMembers.adminIds.includes(admin.id),"Fixture admin must administer the first group");
    const allowedFixtureMembers = new Set([admin.id,member.id]);
    assert.ok(community.memberIds.every(id=>allowedFixtureMembers.has(id)),"Refusing writes: staging community contains accounts outside the dedicated fixtures");
    assert.ok(firstMembers.members.every(member=>allowedFixtureMembers.has(member.id)) && firstMembers.members.some(person=>person.id===member.id),"The first fixture group must contain only dedicated QA accounts, including the member");
    let secondGroupId = configuredSecondGroupId || community.groupIds.find(id=>id!==firstGroupId);
    if (!secondGroupId) {
      const created = await api(admin.page,"/api/community/"+encodeURIComponent(communityId)+"/groups",201,{name:"QA cross-group fixture",description:"Dedicated authenticated community regression group",memberIds:[member.id]});
      secondGroupId = created.group.id;
      community.groupIds = created.community.groupIds;
    }
    const groupIds = [firstGroupId,secondGroupId];
    assert.deepEqual([...community.groupIds].sort(),[...groupIds].sort(),"Only the two dedicated fixture groups may receive test broadcasts");
    for (const groupId of groupIds) {
      const directory = await api(admin.page,"/api/group/"+encodeURIComponent(groupId)+"/members");
      assert.ok(directory.members.every(person=>allowedFixtureMembers.has(person.id)),"Refusing to broadcast to a group with non-fixture recipients");
      for (const account of [admin,member]) {
        const groups = await api(account.page,"/api/group/list");
        assert.ok(groups.some(g=>g.id===groupId),"Both QA accounts must belong to both fixture groups");
      }
    }
    await api(outsider.page,endpoint,403);
    const marker = "QA "+randomUUID().slice(0,8);
    await api(member.page,endpoint,403,{action:"createPoll",question:marker+" unauthorized?",options:["A","B"],requestId:requestId()});
    const question = marker+" shared poll?";
    await openPollComposer(admin.page,community.name,question);
    let firstPayload, firstResult;
    let resolveFirst, rejectFirst;
    const firstSent = new Promise((resolve,reject)=>{ resolveFirst=resolve; rejectFirst=reject; });
    await admin.page.route("**"+endpoint,async route=>{
        if(route.request().method()!=="POST") return route.continue();
        try {
          firstPayload = route.request().postDataJSON();
          const response = await route.fetch();
          assert.equal(response.status(),200);
          firstResult = await response.json();
          assert.ok(firstResult.result?.id);
          await route.abort("failed");
          resolveFirst();
        } catch(error) { await route.abort().catch(()=>{}); rejectFirst(error); }
    });
    await admin.page.getByRole("button",{name:"Create poll",exact:true}).click();
    await Promise.race([firstSent,new Promise((_,reject)=>setTimeout(()=>reject(new Error("Lost-response test did not submit")),30000))]);
    await admin.page.unroute("**"+endpoint);
    await openPollComposer(admin.page,community.name,question);
    let secondPayload;
    await admin.page.route("**"+endpoint,async route=>{
      if(route.request().method()==="POST") secondPayload=route.request().postDataJSON();
      await route.continue();
    });
    const retryResponse = admin.page.waitForResponse(r=>r.url()===base+endpoint && r.request().method()==="POST");
    await admin.page.getByRole("button",{name:"Create poll",exact:true}).click();
    const retry = await retryResponse;
    assert.equal(retry.status(),200);
    const replay = await retry.json();
    assert.equal(secondPayload.requestId,firstPayload.requestId,"Reload must reuse the pending request identifier");
    assert.equal(replay.result.id,firstResult.result.id);
    assert.equal(replay.replayed,true);
    await admin.page.unroute("**"+endpoint);
    const pollId = firstResult.result.id;
    const state = await api(admin.page,endpoint);
    assert.equal(state.features.polls.filter(p=>p.question===question).length,1);
    for (const groupId of groupIds) {
      const history = await api(member.page,"/api/message/history?chatId="+encodeURIComponent("group--"+groupId)+"&limit=50");
      assert.equal(history.messages.filter(m=>m.featureId===pollId).length,1);
    }
    let card = await openCard(member.page,groupIds[0],pollId);
    await card.getByRole("button",{name:/Choice Alpha/}).click();
    await card.getByRole("button",{name:/Choice Alpha/,pressed:true}).waitFor();
    card = await openCard(member.page,groupIds[1],pollId);
    await card.getByRole("button",{name:/Choice Alpha/,pressed:true}).waitFor();
    await card.getByRole("button",{name:/Choice Beta/}).click();
    await card.getByRole("button",{name:/Choice Beta/,pressed:true}).waitFor();
    card = await openCard(member.page,groupIds[0],pollId);
    await card.getByRole("button",{name:/Choice Beta/,pressed:true}).waitFor();
    const eventPayload = {action:"createEvent",title:marker+" shared event",startsAt:Date.now()+3600000,requestId:requestId()};
    const event = await api(admin.page,endpoint,200,eventPayload);
    const eventReplay = await api(admin.page,endpoint,200,eventPayload);
    assert.equal(eventReplay.result.id,event.result.id);
    await api(admin.page,endpoint,409,{...eventPayload,title:"Different"});
    card = await openCard(member.page,groupIds[0],event.result.id);
    await card.getByRole("button",{name:"going",exact:true}).click();
    await card.getByRole("button",{name:"going",exact:true,pressed:true}).waitFor();
    card = await openCard(member.page,groupIds[1],event.result.id);
    await card.getByRole("button",{name:"going",exact:true,pressed:true}).waitFor();
    await card.getByRole("button",{name:"maybe",exact:true}).click();
    await card.getByRole("button",{name:"maybe",exact:true,pressed:true}).waitFor();
    card = await openCard(member.page,groupIds[0],event.result.id);
    await card.getByRole("button",{name:"maybe",exact:true,pressed:true}).waitFor();
    await api(outsider.page,endpoint,403,{action:"votePoll",pollId,optionIds:[firstResult.result.options[0].id]});
    const announcementEndpoint = "/api/community/"+encodeURIComponent(communityId)+"/announcements";
    const attachmentBytes = Buffer.from(marker+" attachment verification\n","utf8");
    const attachmentRequestId = requestId();
    const multipart = (buffer=attachmentBytes) => ({text:marker+" attachment",requestId:attachmentRequestId,file:{name:"qa-notes.txt",mimeType:"text/plain",buffer}});
    const publishAttachment = (page,buffer) => page.request.post(base+announcementEndpoint,{multipart:multipart(buffer)});
    const denied = await publishAttachment(member.page);
    assert.equal(denied.status(),403);
    const uploaded = await publishAttachment(admin.page);
    assert.equal(uploaded.status(),201,"Encrypted attachment upload must succeed in staging");
    const {announcement} = await uploaded.json();
    assert.ok(announcement.attachment?.id);
    assert.equal(announcement.attachment.fileSize,attachmentBytes.length);
    // Verify the public response contract, not a storage-provider hostname.
    // Any unexpected property (including storage URLs or encryption metadata)
    // must fail the test regardless of provider or URL format.
    assert.deepEqual(Object.keys(announcement).sort(), ["attachment","authorId","authorName","createdAt","id","text"]);
    assert.match(announcement.id,/^[A-Za-z0-9_-]{12}$/);
    assert.equal(announcement.authorId,admin.id);
    assert.equal(typeof announcement.authorName,"string");
    assert.ok(Number.isFinite(announcement.createdAt));
    assert.equal(announcement.text,marker+" attachment");
    assert.deepEqual(Object.keys(announcement.attachment).sort(),["digest","fileName","fileSize","id"]);
    assert.match(announcement.attachment.id,/^[A-Za-z0-9_-]{24}$/);
    assert.equal(announcement.attachment.fileName,"qa-notes.txt");
    assert.equal(announcement.attachment.digest,createHash("sha256").update(attachmentBytes).digest("hex"));
    const replayed = await publishAttachment(admin.page);
    assert.equal(replayed.status(),200);
    assert.deepEqual((await replayed.json()).announcement,announcement,"Replay must return only the same public metadata");
    const feed = await api(member.page,announcementEndpoint);
    assert.deepEqual(feed.announcements.find(item=>item.id===announcement.id),announcement,"Announcement feed must expose only the verified public metadata");
    const conflict = await publishAttachment(admin.page,Buffer.from("Different bytes"));
    assert.equal(conflict.status(),409);
    const downloadPath=announcementEndpoint+"?attachment="+encodeURIComponent(announcement.attachment.id);
    const forbidden=await outsider.page.request.get(base+downloadPath);
    assert.equal(forbidden.status(),403);
    const authorized=await member.page.request.get(base+downloadPath);
    assert.equal(authorized.status(),200);
    assert.match(authorized.headers()["content-disposition"],/^attachment;/);
    assert.equal(authorized.headers()["cache-control"],"private, no-store");
    assert.deepEqual(await authorized.body(),attachmentBytes);
    for (const groupId of groupIds) {
      const history = await api(member.page,"/api/message/history?chatId="+encodeURIComponent("group--"+groupId)+"&limit=50");
      const messages=history.messages.filter(message=>message.communityAnnouncementId===announcement.id);
      assert.equal(messages.length,1,"Attachment broadcast must appear once per group");
      assert.equal(messages[0].mediaUrl,downloadPath);
      await member.page.goto(base+"/dashboard/chats/group--"+encodeURIComponent(groupId),{waitUntil:"domcontentloaded"});
      const link=member.page.locator("a").filter({hasText:"qa-notes.txt"}).and(member.page.locator("a[href="+JSON.stringify(downloadPath)+"]"));
      await link.waitFor({state:"visible",timeout:30000});
      const downloadPromise=member.page.waitForEvent("download");
      await link.click();
      const download=await downloadPromise;
      assert.equal(download.suggestedFilename(),"qa-notes.txt");
      const stream=await download.createReadStream();
      const chunks=[];
      for await (const chunk of stream) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks),attachmentBytes);
    }
    console.log("Authenticated cross-group poll, RSVP, reload retry, attachment download and authorization checks passed.");
  } finally { await browser.close(); }
}
main().catch(error=>{ console.error("Staging community E2E failed:",error.message); process.exitCode=1; });
