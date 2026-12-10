// Dedicated, opt-in staging test. Never log credentials, keys, ciphertext,
// plaintext, or Playwright traces. All message content is synthetic.
const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { chromium } = require("playwright");
const { Redis } = require("@upstash/redis");
const { validateStagingOrigin, prepareBrowserContext } = require("./staging-target.cjs");
const endpoint = "/api/e2ee/experimental-messages";
const required = name => { assert.ok(process.env[name], "Missing staging setting: "+name); return process.env[name]; };
const hash = value => createHash("sha256").update(value).digest("hex");
const digest = value => hash(JSON.stringify(value));
const timeout = 60000;
const click = (page,name) => page.getByRole("button",{name,exact:true}).click({timeout});
const waitText = (page,pattern) => page.getByText(pattern).first().waitFor({state:"visible",timeout});
async function responseJson(response,expected,label) {
  assert.equal(response.status(),expected,label+" HTTP status");
  return response.json();
}
async function registry(account,base) {
  const result=await responseJson(await account.context.request.get(base+"/api/e2ee/devices",{maxRedirects:0}),200,"Device directory");
  assert.equal(result.accountId,account.id);
  assert.equal(result.experimentalMessagesEnabled,true,"All experimental flags must be enabled on isolated staging");
  assert.equal(result.encryptionActive,false,"Legacy chat encryption must remain inactive");
  return result.devices;
}
async function login(browser,base,role){
  const context=await browser.newContext();
  await prepareBrowserContext(context,base);
  const page=await context.newPage();
  await page.goto(base+"/login",{waitUntil:"domcontentloaded"});
  assert.equal(new URL(page.url()).origin,base,"Credentials origin mismatch");
  await page.locator("#login-email").fill(required("CHATAPP_E2EE_"+role+"_EMAIL"));
  await page.locator("#login-password").fill(required("CHATAPP_E2EE_"+role+"_PASSWORD"));
  await click(page,"Sign In with Password");
  await page.waitForURL(url=>url.origin===base&&url.pathname.startsWith("/dashboard"),{timeout});
  const session=await responseJson(await context.request.get(base+"/api/auth/session",{maxRedirects:0}),200,"Session");
  assert.ok(session.user?.id&&!session.user.mfaPending,"Dedicated QA account must have a complete authenticated session");
  return {context,page,id:session.user.id};
}
async function ensureFixture(account,peer,base){
  const friends=await responseJson(await account.context.request.get(base+"/api/friends/list",{maxRedirects:0}),200,"Friend list");
  assert.ok(Array.isArray(friends)&&friends.length===1&&friends[0].id===peer.id,"Use dedicated mutually connected fixture accounts only");
  const devices=await registry(account,base);
  assert.ok(devices.every(d=>d.revokedAt!==null),"Refusing to use account with existing active devices");
  assert.ok(devices.length<63,"Fixture lifetime registration limit nearly exhausted; provision new fixtures");
}
async function enroll(account,base,name){
  const {page}=account;
  account.createdName=name;
  await page.goto(base+"/dashboard/security",{waitUntil:"domcontentloaded"});
  await page.getByLabel("Register this browser",{exact:true}).fill(name);
  await click(page,"Register browser");
  await waitText(page,"Browser registered. Device remains unverified.");
  const own=(await registry(account,base)).filter(d=>d.name===name&&d.revokedAt===null);
  assert.equal(own.length,1,"Exactly one fixture device must be registered");
  account.deviceId=own[0].deviceId;
  await click(page,"Publish initial keys");
  await waitText(page,"Initial public keys published. Message encryption remains inactive.");
  await page.getByText("This browser's public identity",{exact:true}).click();
  account.publicCode=await page.getByLabel("Public identity code",{exact:true}).inputValue();
  assert.equal(JSON.parse(account.publicCode)[2],account.deviceId);
}
async function selectPeer(account,peer){
  await account.page.locator("#e2ee-peer").selectOption(peer.id);
  await click(account.page,"Retrieve signed devices");
  await account.page.getByText(peer.deviceId,{exact:true}).waitFor({timeout});
}
async function compare(account,peer){
  await selectPeer(account,peer);
  await click(account.page,"Compare peer identity");
  await account.page.locator("#remote-code").fill(peer.publicCode);
  await account.page.getByText("I obtained the code independently from my friend.",{exact:true}).click();
  await click(account.page,"Compare and save peer keys");
  await waitText(account.page,"Keys compared on this browser");
}
// Optional native SAS UI journey, using the same dedicated disposable
// participants. Never print SAS codes or verification packets.
async function verifySas(alice,bob,base){
  const a=alice.page,b=bob.page;
  for(const [account,peer] of [[alice,bob],[bob,alice]]){
    const info=await responseJson(await account.context.request.get(base+"/api/e2ee/devices",{maxRedirects:0}),200,"SAS directory");
    assert.equal(info.sasEnabled,true,"SAS must be enabled explicitly on isolated staging");
    assert.equal(info.encryptionActive,false);
    await selectPeer(account,peer);
    await click(account.page,"Interactive device verification");
  }
  const panel=page=>page.getByRole("region",{name:"Experimental native device verification"});
  const button=(page,name)=>panel(page).getByRole("button",{name,exact:true});
  const status=(page,pattern)=>panel(page).getByText(pattern).waitFor({state:"visible",timeout});
  async function advance(page,name,next){
    await button(page,name).click({timeout});
    await status(page,next);
  }
  await status(a,"No active request");
  await status(b,"No active request");
  // An independent tab must not gain access to the same live crypto machine.
  const competing=await alice.context.newPage();
  try{
    await competing.goto(base+"/dashboard/security",{waitUntil:"domcontentloaded"});
    const locked=await competing.evaluate(()=>navigator.locks.query());
    assert.ok(locked.held.some(lock=>lock.name.startsWith("chatplus-e2ee:")),"Active verification must hold the account lock");
  }finally{await competing.close();}
  await advance(a,"Request verification","Waiting for peer; refresh after their action");
  await advance(b,"Refresh verification","Incoming verification request");
  await advance(b,"Accept request","Both devices ready");
  await advance(b,"Start SAS","Waiting for peer; refresh after their action");
  await advance(a,"Refresh verification","Accept native SAS exchange");
  await advance(a,"Accept SAS exchange","Waiting for peer; refresh after their action");
  await button(b,"Refresh verification").click({timeout});
  await button(a,"Refresh verification").click({timeout});
  await status(a,"Compare the values independently");
  await button(b,"Refresh verification").click({timeout});
  await status(b,"Compare the values independently");
  const decimals=page=>panel(page).locator("p.font-mono").innerText();
  const left=await decimals(a),right=await decimals(b);
  assert.ok(/^\d{4} · \d{4} · \d{4}$/.test(left)&&left===right,"Independent native SAS values must agree");
  assert.equal(await button(a,"Values match").isEnabled(),false,"Explicit comparison required");
  const acknowledge=page=>panel(page).getByLabel("I independently compared these values with the other person.");
  await acknowledge(a).check();
  await advance(a,"Values match","Waiting for the peer to confirm");
  await button(b,"Refresh verification").click({timeout});
  await status(b,"Compare the values independently");
  await acknowledge(b).check();
  await button(b,"Values match").click({timeout});
  await button(a,"Refresh verification").click({timeout});
  await status(a,"Native SDK verification completed");
  if(await button(b,"Refresh verification").isVisible())await button(b,"Refresh verification").click({timeout});
  await status(b,"Native SDK verification completed");
  for(const page of [a,b]){
    await button(page,"Close verification").click({timeout});
    await panel(page).waitFor({state:"hidden",timeout});
  }
  console.log("PASS: independent authenticated native SAS UI, explicit mutual confirmation, and account lock.");
}
async function prepare(account){
  await click(account.page,"Prepare peer sessions");
  await waitText(account.page,/Peer session preparation completed|No missing peer sessions/);
}
async function rotate(account,peer){
  await click(account.page,"Rotate and exchange test room key");
  await waitText(account.page,/Rotated experimental room key queued/);
  await click(peer.page,"Retrieve test events");
  await waitText(peer.page,/1 encrypted test event\(s\) processed and acknowledged/);
}
async function requestMessage(account,base,payload){
  return account.context.request.post(base+endpoint,{headers:{origin:base},data:payload,maxRedirects:0});
}
async function revokeCreated(account,base){
  if(!account?.createdName)return;
  const devices=await registry(account,base);
  const created=devices.find(d=>d.name===account.createdName&&d.revokedAt===null);
  if(!created)return;
  const response=await account.context.request.post(base+"/api/e2ee/devices",{headers:{origin:base},data:{action:"revoke",deviceId:created.deviceId},maxRedirects:0});
  assert.equal(response.status(),200,"Fixture device cleanup failed; revoke the uniquely named QA device manually");
}
async function auditStorage(redis,prefix,base,alice,bob,send,sentinel){
  const roomDigest=digest([base,...[alice.id,bob.id].sort()]);
  const eventKey=digest([alice.id,alice.deviceId,send.eventId]);
  const raw=await redis.hget(prefix+"e2ee:experimental-messages:"+roomDigest,eventKey);
  assert.ok(raw,"Read-only Redis audit must find the committed ciphertext record");
  const record=typeof raw==="string"?JSON.parse(raw):raw;
  assert.equal(record.eventId,send.eventId);
  assert.equal(record.content.ciphertext,send.content.ciphertext);
  assert.equal(record.content.algorithm,"m.megolm.v1.aes-sha2");
  assert.ok(!JSON.stringify(record).includes(sentinel),"Synthetic plaintext leaked into persisted experimental history");
  assert.ok(!Object.hasOwn(record,"text")&&!Object.hasOwn(record.content,"body"),"Plaintext fields stored");
  return record.sequence;
}
async function main(){
  const base=validateStagingOrigin();
  assert.equal(process.env.GITHUB_REF_NAME,"staging","E2EE authenticated validation is staging-branch only");
  assert.equal(process.env.CHATAPP_E2EE_CONFIRMATION,"dedicated-e2ee-fixtures","Explicit dedicated fixture confirmation required");
  const prefix=required("CHATAPP_E2EE_REDIS_PREFIX");
  assert.equal(prefix,"staging:","Read-only storage audit must target the isolated staging namespace");
  const redisUrl=new URL(required("CHATAPP_E2EE_REDIS_REST_URL"));
  assert.ok(redisUrl.protocol==="https:"&&redisUrl.hostname.endsWith(".upstash.io")&&!redisUrl.username&&!redisUrl.password&&!redisUrl.search&&!redisUrl.hash&&redisUrl.pathname==="/","Expected dedicated Upstash HTTPS REST origin");
  const redis=new Redis({url:redisUrl.origin,token:required("CHATAPP_E2EE_REDIS_READONLY_TOKEN")});
  const browser=await chromium.launch({headless:true});
  let alice,bob,outsider;
  const run="QA E2EE "+randomUUID();
  try{
    alice=await login(browser,base,"ALICE");
    bob=await login(browser,base,"BOB");
    outsider=await login(browser,base,"OUTSIDER");
    assert.equal(new Set([alice.id,bob.id,outsider.id]).size,3,"Fixture accounts must be distinct");
    await ensureFixture(alice,bob,base);
    await ensureFixture(bob,alice,base);
    const outsiderFriends=await responseJson(await outsider.context.request.get(base+"/api/friends/list",{maxRedirects:0}),200,"Outsider friend list");
    assert.ok(Array.isArray(outsiderFriends)&&outsiderFriends.every(f=>f.id!==alice.id&&f.id!==bob.id),"Outsider must not be connected to either fixture");
    await enroll(alice,base,run+" A");
    await enroll(bob,base,run+" B");
    if(process.env.CHATAPP_E2EE_VALIDATE_SAS==="true")await verifySas(alice,bob,base);
    await compare(alice,bob);
    await compare(bob,alice);
    await prepare(alice);
    await rotate(alice,bob);
    const sentinel="synthetic-e2ee-"+randomUUID();
    const messages=alice.page.getByLabel("Synthetic test message",{exact:true});
    let first,accepted,retry,networkLeak=false;
    const inspect=request=>{
      if(request.postData()?.includes(sentinel))networkLeak=true;
    };
    alice.page.on("request",inspect);
    bob.page.on("request",inspect);
    await alice.page.route("**"+endpoint,async route=>{
      const payload=route.request().postDataJSON();
      if(payload.action!=="send")return route.continue();
      first=payload;
      const response=await route.fetch({maxRedirects:0});
      accepted=await responseJson(response,202,"Original send");
      await route.abort("failed"); // Server committed; browser loses response.
    });
    await messages.fill(sentinel);
    await click(alice.page,"Encrypt and send test message");
    await waitText(alice.page,/Experimental message operation failed/);
    await alice.page.unroute("**"+endpoint);
    assert.ok(first&&accepted,"Lost-response test must commit before abort");
    assert.equal(first.content.algorithm,"m.megolm.v1.aes-sha2");
    assert.ok(!JSON.stringify(first).includes(sentinel),"Plaintext leaked into send request");
    assert.equal(accepted.eventId,first.eventId);
    const sequence=await auditStorage(redis,prefix,base,alice,bob,first,sentinel);
    await alice.page.reload({waitUntil:"domcontentloaded"});
    await selectPeer(alice,bob);
    await alice.page.route("**"+endpoint,async route=>{
      const payload=route.request().postDataJSON();
      if(payload.action==="send")retry=payload;
      await route.continue();
    });
    const retryResponse=alice.page.waitForResponse(response=>response.url()===base+endpoint&&response.request().postDataJSON()?.action==="send",{timeout});
    await click(alice.page,"Retry encrypted message");
    const retried=await responseJson(await retryResponse,202,"Ciphertext retry");
    await waitText(alice.page,/Encrypted test message accepted/);
    await alice.page.unroute("**"+endpoint);
    assert.ok(retry,"Browser must issue a retry");
    assert.equal(retry.eventId,first.eventId);
    assert.deepEqual(retry.content,first.content);
    assert.deepEqual(retry.recipients,first.recipients);
    assert.equal(retry.createdAt,first.createdAt);
    assert.notEqual(retry.nonce,first.nonce);
    assert.equal(retried.duplicate,true);
    assert.equal(retried.sequence,sequence);
    assert.equal((await requestMessage(alice,base,retry)).status(),409,"Signed request replay must be rejected");
    assert.equal((await requestMessage(outsider,base,retry)).status(),403,"Unrelated account cannot submit another device proof");
    assert.equal(await auditStorage(redis,prefix,base,alice,bob,first,sentinel),sequence);
    let historyRequest,historyResponse;
    await bob.page.route("**"+endpoint,async route=>{
      const payload=route.request().postDataJSON();
      if(payload.action!=="history")return route.continue();
      historyRequest=payload;
      const response=await route.fetch({maxRedirects:0});
      historyResponse=await responseJson(response,200,"Recipient ciphertext history");
      assert.ok(!JSON.stringify(historyResponse).includes(sentinel),"Plaintext leaked into history response");
      await route.fulfill({response});
    });
    await click(bob.page,"Retrieve and decrypt history");
    await bob.page.getByText(sentinel,{exact:true}).waitFor({timeout});
    await bob.page.unroute("**"+endpoint);
    assert.ok(historyRequest&&historyResponse,"Recipient must retrieve ciphertext before local decryption");
    assert.equal(historyResponse.events.filter(e=>e.eventId===first.eventId).length,1,"History must contain a single committed message");
    await bob.page.reload({waitUntil:"domcontentloaded"});
    await selectPeer(bob,alice);
    await click(bob.page,"Retrieve and decrypt history");
    await bob.page.getByText(sentinel,{exact:true}).waitFor({timeout});
    assert.equal(await bob.page.getByText(sentinel,{exact:true}).count(),1);
    // A second exchange must generate a different outbound session ID.
    await rotate(alice,bob);
    const next="synthetic-rotation-"+randomUUID();
    let rotated;
    await alice.page.route("**"+endpoint,async route=>{
      const payload=route.request().postDataJSON();
      if(payload.action==="send")rotated=payload;
      await route.continue();
    });
    await messages.fill(next);
    await click(alice.page,"Encrypt and send test message");
    await waitText(alice.page,/Encrypted test message accepted/);
    await alice.page.unroute("**"+endpoint);
    assert.ok(rotated);
    assert.notEqual(rotated.content.session_id,first.content.session_id);
    await auditStorage(redis,prefix,base,alice,bob,rotated,next);
    await click(bob.page,"Retrieve and decrypt history");
    await bob.page.getByText(next,{exact:true}).waitFor({timeout});
    assert.equal(networkLeak,false,"Synthetic plaintext appeared in an outgoing browser request");
    await revokeCreated(bob,base);
    assert.equal((await requestMessage(bob,base,historyRequest)).status(),403,"Revoked device must not retrieve history");
    await alice.page.locator("#e2ee-test-text").fill("synthetic revoked-device check");
    await click(alice.page,"Encrypt and send test message");
    await waitText(alice.page,/Experimental message operation failed/);
    console.log("PASS: authenticated independent browsers, encrypted storage, lost-response retry, replay and outsider rejection, reload decryption, session rotation and revocation.");
  }finally{
    try{await revokeCreated(alice,base);}finally{
      try{await revokeCreated(bob,base);}finally{await browser.close();}
    }
  }
}
// Never print Playwright call logs or response bodies, which may contain
// credentials or fixture data. Assertions intentionally use static labels.
main().catch(error=>{
  console.error("Authenticated E2EE staging validation failed ("+error.name+"). Inspect the failing step without exposing credentials; revoke uniquely named QA devices if cleanup failed.");
  process.exitCode=1;
});
