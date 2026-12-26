const { failureLocation } = require("./staging-check-failure.cjs");
const { verifyCommunityJourney } = require("./community-journey.cjs");
const { verifyAttachmentDownload } = require("./verify-attachment-download.cjs");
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
function checkStatus(label, response, expected) {
  const status = response.status();
  if (status !== expected) console.error("Staging attachment check:", label, "expected", expected, "received", status);
  assert.equal(status, expected, label);
}


// Synthetic files only. Called after verifying the private QA group membership
// and the isolated Blob opt-in. Never log storage URLs or session data.
async function verifyAIDuplicate(page) {
  await page.goto(base+"/dashboard/ai",{waitUntil:"networkidle"});
  const file = {name:randomUUID()+".txt",mimeType:"text/plain",buffer:Buffer.from("duplicate draft fixture\n".repeat(300))};
  let uploads = 0;
  const count = request => {
    if (request.method()==="POST" && new URL(request.url()).pathname==="/api/ai/attachments/upload") uploads++;
  };
  page.on("request",count);
  try {
    await page.getByLabel("Choose AI attachments").setInputFiles([file,{...file,name:randomUUID()+".txt"}]);
    await page.getByText(/Skipped a duplicate file/).waitFor({timeout:45000});
    await page.getByText(/KiB stored.*Ready to send/).waitFor();
    assert.equal(uploads,1,"Only one AI upload should be authorized");
    await page.getByRole("button",{name:"Remove "+file.name,exact:true}).click();
    await page.getByText(/KiB stored.*Ready to send/).waitFor({state:"detached"});
    console.log("AI draft duplicate skipped with one authorization and compressed size displayed.");
  } finally { page.off("request",count); }
}

async function verifyCompressedChat(sender, receiver, groupId) {
  const chatId = "group--"+groupId;
  const url = base+"/dashboard/chats/"+encodeURIComponent(chatId);
  const video = require("./video-samples.cjs").videoSamples();
  const wave = Buffer.alloc(8044,128);
  Buffer.from("52494646641f000057415645666d74201000000001000100401f0000401f00000100080064617461401f0000","hex").copy(wave);
  for (const file of [
    {name:randomUUID()+".txt",mimeType:"text/plain",buffer:Buffer.from("ChatPlus lossless storage check\n".repeat(256))},
    {name:randomUUID()+".wav",mimeType:"audio/wav",buffer:wave},
    {name:randomUUID()+".webm",mimeType:"video/webm",buffer:video.packed},
    {name:randomUUID()+".webm",mimeType:"video/webm",buffer:video.raw,raw:true},
  ]) {
    await sender.goto(url,{waitUntil:"networkidle"});
    await sender.locator('input[type="file"][accept*=".txt"]').setInputFiles(file);
    await sender.getByText(file.name,{exact:true}).waitFor();
    const send = sender.getByRole("button",{name:"Send message",exact:true});
    if (file.mimeType==="text/plain") {
      let uploads = 0;
      const count = request => {
        if (request.method()==="POST" && new URL(request.url()).pathname==="/api/upload") uploads++;
      };
      sender.on("request",count);
      const endpoint = base+"/api/message/send";
      const failure = "QA simulated rejection";
      let first;
      await sender.route(endpoint, async route => {
        first = route.request().postDataJSON();
        await route.fulfill({status:409,contentType:"text/plain",body:failure});
      },{times:1});
      await send.click();
      await sender.getByText(failure,{exact:true}).waitFor();
      await sender.locator('input[type="file"][accept*=".txt"]').setInputFiles(file);
      await sender.getByText("Already uploaded. Send again to retry.",{exact:true}).waitFor();
      const [retry] = await Promise.all([sender.waitForRequest(endpoint), send.click()]);
      sender.off("request",count);
      const second = retry.postDataJSON();
      assert.ok(first.requestId && first.requestId===second.requestId,"Retry must preserve the request ID");
      assert.ok(first.mediaUrl && first.mediaUrl===second.mediaUrl,"Retry must preserve the uploaded object");
      assert.equal(uploads,1,"Retry must use only one upload authorization");
      console.log("Chat rejected send and reselect preserved one upload and request ID.");
    } else await send.click();
    let message;
    for (let i=0;i<12 && !message;i++) {
      await new Promise(resolve=>setTimeout(resolve,1500));
      const history=await api(receiver,"/api/message/history?chatId="+encodeURIComponent(chatId)+"&limit=50");
      message=history.messages.find(item=>item.fileName===file.name);
    }
    assert.ok(message,"Uploaded attachment must reach the second QA account");
    assert.equal(message.fileSize,file.buffer.length);
    const storedPath = new URL(message.mediaUrl).pathname;
    if (file.raw) assert.ok(!storedPath.startsWith("/cp-gzip-v1/"));
    else assert.ok(storedPath.startsWith("/cp-gzip-v1/"+file.buffer.length+"/"));
    assert.match(message.id,/^[\w-]+$/);
    await receiver.goto(url,{waitUntil:"domcontentloaded"});
    const row=receiver.locator("#message-"+message.id);
    await row.scrollIntoViewIfNeeded();
    if (file.mimeType==="text/plain") {
      const [download]=await Promise.all([
        receiver.waitForEvent("download",{timeout:20000}),
        row.getByRole("button").filter({hasText:file.name}).click(),
      ]);
      assert.equal(download.suggestedFilename(),file.name);
      const chunks=[];
      for await (const chunk of await download.createReadStream()) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks),file.buffer);
    } else if (file.mimeType==="video/webm") {
      const player = row.locator("video");
      await player.waitFor({state:"visible",timeout:30000});
      const result = await player.evaluate(async (element,raw)=>{
        if (element.src.startsWith("blob:") === raw) throw Error("Unexpected video source");
        element.muted = true;
        const played = new Promise((resolve,reject)=>{
          const timer = setTimeout(()=>reject(Error("Video stalled")),15000);
          element.addEventListener("ended",()=>{clearTimeout(timer);resolve();},{once:true});
          element.addEventListener("error",()=>{clearTimeout(timer);reject(Error("Decode failed"));},{once:true});
        });
        await Promise.all([element.play(),played]);
        const bytes = await (await fetch(element.src,{credentials:"omit",redirect:"error"})).arrayBuffer();
        return {width:element.videoWidth,height:element.videoHeight,time:element.currentTime,
          digest:Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)))};
      },!!file.raw);
      assert.equal(result.width,64);
      assert.equal(result.height,48);
      assert.ok(result.time>=0.9);
      assert.deepEqual(result.digest,Array.from(createHash("sha256").update(file.buffer).digest()));
      console.log("Staging video decoded to end and SHA-256 matched",file.raw?"raw":"compressed");
    } else {
      const audio=row.locator("audio");
      await audio.waitFor({state:"attached"});
      const digest=await audio.evaluate(async element=>{
        if (!element.src.startsWith("blob:")) throw Error("Expected restored audio");
        const bytes=await (await fetch(element.src)).arrayBuffer();
        return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)));
      });
      assert.deepEqual(digest,Array.from(createHash("sha256").update(file.buffer).digest()));
      await row.getByRole("button",{name:"Play voice message"}).click();
      await receiver.waitForFunction(id=>document.getElementById(id)?.querySelector("audio")?.currentTime>0,
        "message-"+message.id,{timeout:10000});
    }
    if (!file.raw) console.log("Staging compressed chat round trip passed",file.mimeType);
  }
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
    const marker = "QA "+randomUUID().slice(0,8);
    await verifyCommunityJourney({ base, admin, member, outsider, community, groupIds, marker });
    if (process.env.CHATAPP_ISOLATED_BLOB !== "true") {
      console.warn("::warning::Community polling and RSVP passed. Live attachment writes withheld until separate Blob storage is confirmed.");
      return;
    }
    const announcementEndpoint = "/api/community/"+encodeURIComponent(communityId)+"/announcements";
    const attachmentBytes = Buffer.from((marker+" attachment verification\n").repeat(192),"utf8");
    const attachmentRequestId = requestId();
    const multipart = (buffer=attachmentBytes) => ({text:marker+" attachment",requestId:attachmentRequestId,file:{name:"qa-notes.txt",mimeType:"text/plain",buffer}});
    const publishAttachment = (page,buffer) => page.request.post(base+announcementEndpoint,{multipart:multipart(buffer)});
    const denied = await publishAttachment(member.page);
    checkStatus("member upload", denied, 403);
    const uploaded = await publishAttachment(admin.page);
    checkStatus("admin upload", uploaded, 201);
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
    checkStatus("idempotent replay", replayed, 200);
    assert.deepEqual((await replayed.json()).announcement,announcement,"Replay must return only the same public metadata");
    const feed = await api(member.page,announcementEndpoint);
    assert.deepEqual(feed.announcements.find(item=>item.id===announcement.id),announcement,"Announcement feed must expose only the verified public metadata");
    const conflict = await publishAttachment(admin.page,Buffer.from("Different bytes"));
    checkStatus("conflicting replay", conflict, 409);
    const downloadPath=announcementEndpoint+"?attachment="+encodeURIComponent(announcement.attachment.id);
    const forbidden=await outsider.page.request.get(base+downloadPath);
    checkStatus("outsider download", forbidden, 403);
    const authorized=await member.page.request.get(base+downloadPath);
    checkStatus("member download", authorized, 200);
    assert.match(authorized.headers()["content-disposition"],/^attachment;/);
    assert.equal(authorized.headers()["cache-control"],"private, no-store");
    assert.deepEqual(await authorized.body(),attachmentBytes);
    for (const groupId of groupIds) {
      const history = await api(member.page,"/api/message/history?chatId="+encodeURIComponent("group--"+groupId)+"&limit=50");
      const messages=history.messages.filter(message=>message.communityAnnouncementId===announcement.id);
      assert.equal(messages.length,1,"Attachment broadcast must appear once per group");
      assert.equal(messages[0].mediaUrl,downloadPath);
      await member.page.goto(base+"/dashboard/chats/group--"+encodeURIComponent(groupId),{waitUntil:"domcontentloaded"});
      await verifyAttachmentDownload(member.page, messages[0].id, "qa-notes.txt", downloadPath, attachmentBytes);
    }
    await verifyCompressedChat(admin.page,member.page,firstGroupId);
    await verifyAIDuplicate(admin.page);
    console.log("Authenticated cross-group poll, RSVP, reload retry, attachment download and authorization checks passed.");
  } finally { await browser.close(); }
}
main().catch(error=>{ console.error("Staging community E2E failed:",error.name, failureLocation(error)); process.exitCode=1; });
