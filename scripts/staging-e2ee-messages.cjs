const { failureLocation, safeErrorName } = require("./staging-check-failure.cjs");
const { signInFixture } = require("./staging-browser-login.cjs");
// Dedicated, opt-in staging test. Never log credentials, keys, ciphertext,
// plaintext, or Playwright traces. All message content is synthetic.
const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { validateStagingOrigin, prepareBrowserContext } = require("./staging-target.cjs");
const endpoint = "/api/e2ee/experimental-messages";
const required = name => { assert.ok(process.env[name], "Missing staging setting: "+name); return process.env[name]; };
const hash = value => createHash("sha256").update(value).digest("hex");
const digest = value => hash(JSON.stringify(value));
const timeout = 60000;
const click = (page,name) => page.getByRole("button",{name,exact:true}).click({timeout});
const waitText = (page,pattern) => page.getByText(pattern).first().waitFor({state:"visible",timeout});
async function responseJson(response,expected,label) {
  if (response.status() !== expected) console.error("E2EE status mismatch", expected, response.status());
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
  const started=Date.now();
  const context=await browser.newContext();
  await prepareBrowserContext(context,base);
  const page=await context.newPage();
  const account=await signInFixture(page,context,{
    base,role,timeout,
    email:required("CHATAPP_E2EE_"+role+"_EMAIL"),
    password:required("CHATAPP_E2EE_"+role+"_PASSWORD"),
    expectedId:process.env["CHATAPP_TEST_E2EE_"+role+"_ID"],
  });
  // The registry requires a sign-in within ten minutes. Leave time for
  // network latency and keep the original browser for the denial check.
  account.refreshForRevocation=()=>Date.now()-started>=8*60_000
    ? login(browser,base,role) : null;
  return account;
}
async function checkFriends(account,peer,base){
  const friends=await responseJson(await account.context.request.get(base+"/api/friends/list",{maxRedirects:0}),200,"Friend list");
  assert.ok(Array.isArray(friends)&&friends.length===1&&friends[0].id===peer.id,"Use dedicated mutually connected fixture accounts only");
}

function managedOrphan(account,role,devices,env,now){
  const active=devices.filter(d=>d.revokedAt===null);
  if(!active.length)return null;
  const suffix=/^qa-superadmin-([a-f0-9]{32})@example\.invalid$/.exec(env.CHATAPP_TEST_SUPERADMIN_EMAIL||"")?.[1];
  const key="CHATAPP_TEST_E2EE_"+role;
  assert.ok(env.GITHUB_ACTIONS==="true" && env.GITHUB_EVENT_NAME==="workflow_dispatch" &&
    env.GITHUB_REPOSITORY==="soumya100/chatplus" && env.GITHUB_REF==="refs/heads/staging" &&
    env.CHATAPP_E2EE_REDIS_PREFIX==="staging:" && suffix && ["ALICE","BOB"].includes(role) &&
    account.id && account.id===env[key+"_ID"] &&
    env[key+"_EMAIL"]==="qa-"+role.toLowerCase()+"-"+suffix+"@example.invalid" &&
    env["CHATAPP_E2EE_"+role+"_EMAIL"]===env[key+"_EMAIL"],"Unmanaged device owner");
  assert.equal(active.length,1,"Ambiguous active devices");
  const d=active[0];
  assert.ok(typeof d.name==="string" && /^QA E2EE [a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12} [AB]$/.test(d.name) &&
    d.name.endsWith(" "+role[0]) && typeof d.deviceId==="string" && /^[a-zA-Z0-9_-]{8,64}$/.test(d.deviceId) &&
    Number.isSafeInteger(d.createdAt) && d.createdAt>0 && now-d.createdAt>=30*60*1000,
    "Refusing to revoke an unknown or recent device");
  return d;
}

async function ensureFixtures(alice,bob,base,env=process.env,now=Date.now()){
  // Validate both owners and registries before any change. Only the protected
  // fixture installer publishes masked IDs after checking private ownership.
  const plan=[];
  for(const [account,role] of [[alice,"ALICE"],[bob,"BOB"]]){
    const devices=await registry(account,base);
    assert.ok(devices.length<63,"Fixture lifetime registration limit nearly exhausted; provision new fixtures");
    assert.ok(devices.every(d=>d.revokedAt===null||Number.isSafeInteger(d.revokedAt)&&d.revokedAt>0));
    const orphan=managedOrphan(account,role,devices,env,now);
    if(orphan)plan.push([account,orphan]);
  }
  for(const [account,orphan] of plan){
    const devices=await revokeAndVerify(account,base,orphan);
    assert.ok(devices.every(d=>d.revokedAt!==null),"Refusing to use account with existing active devices");
  }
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
  const identity = page.locator("details").filter({ has: page.getByLabel("Public identity code", { exact: true }) });
  if (!await identity.evaluate(panel => panel.open)) await identity.locator("summary").click();
  await page.getByLabel("Public identity code",{exact:true}).waitFor({state:"visible",timeout});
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
  const panel=page=>page.getByRole("region",{name:"Experimental native device verification"});
  const button=(page,name)=>panel(page).getByRole("button",{name,exact:true});
  const status=(page,pattern)=>panel(page).getByText(pattern,{exact:typeof pattern==="string"}).waitFor({state:"visible",timeout});
  const settled=page=>panel(page).getByText("Processing verification…",{exact:true}).waitFor({state:"hidden",timeout});
  async function press(page,name){
    await button(page,name).click({timeout});
    await settled(page);
  }
  async function advance(page,name,next){
    await press(page,name);
    const error = panel(page).getByRole("alert");
    if (await error.isVisible()) {
      const detail = await error.innerText();
      const known = ["Verification identity changed.", "No confirmed native verification for final packet.", "Native verification did not complete.", "Native verification rejected the transaction.", "Verification transport rejected the request. Start a new session after expiry.", "Native verification did not establish local device trust.", "Invalid verification acknowledgement.", "Unexpected native verification flow.", "Verification transaction expired or invalidated.", "Unexpected verification receipt."];
      console.error("Verification stopped during", name, known.includes(detail) ? detail : "unclassified verification error");
      throw new Error("Verification action failed");
    }
    await status(page,next);
  }
  async function openPair(){
    for(const [account,peer] of [[alice,bob],[bob,alice]]){
      const info=await responseJson(await account.context.request.get(base+"/api/e2ee/devices",{maxRedirects:0}),200,"SAS directory");
      assert.equal(info.sasEnabled,true,"SAS must be enabled explicitly on isolated staging");
      assert.equal(info.encryptionActive,false);
      await selectPeer(account,peer);
      await click(account.page,"Interactive device verification");
      await status(account.page,"No active request");
      await settled(account.page);
    }
  }
  async function closePair(){
    for(const page of [a,b]){
      await button(page,"Close verification").click({timeout});
      await panel(page).waitFor({state:"hidden",timeout});
    }
  }
  async function compareFlow(){
    let requestId;
    const observe=req=>{
      if(new URL(req.url()).pathname!=="/api/e2ee/sas"||req.method()!=="POST")return;
      const body=req.postDataJSON();
      if(body.action==="send"&&body.event?.type==="m.key.verification.request")requestId=body.flowId;
    };
    a.on("request",observe);
    try{
      await advance(a,"Request verification","Waiting for peer; refresh after their action");
    }finally{a.off("request",observe);}
    assert.ok(/^[a-f0-9]{16,128}$/.test(requestId||""),"Expected native transaction ID");
    await advance(b,"Refresh verification","Incoming verification request");
    await advance(b,"Accept request","Both devices ready");
    await advance(b,"Start SAS","Waiting for peer; refresh after their action");
    await advance(a,"Refresh verification","Accept native SAS exchange");
    await advance(a,"Accept SAS exchange","Waiting for peer; refresh after their action");
    await press(b,"Refresh verification");
    await advance(a,"Refresh verification","Compare the values independently");
    await advance(b,"Refresh verification","Compare the values independently");
    const decimals=page=>panel(page).locator("p.font-mono").last().innerText();
    const left=await decimals(a),right=await decimals(b);
    assert.ok(/^\d{4} · \d{4} · \d{4}$/.test(left)&&left===right,"Independent native SAS values must agree");
    assert.equal(await button(a,"Values match").isEnabled(),false,"Explicit comparison required");
    assert.equal(await button(b,"Values match").isEnabled(),false,"Peer must confirm independently");
    return requestId;
  }
  await openPair();
  // Actual nonblocking contention attempt, without opening another SDK store.
  const competing=await alice.context.newPage();
  try{
    await competing.goto(base+"/dashboard/security",{waitUntil:"domcontentloaded"});
    const blocked=await competing.evaluate(async()=>{
      const state=await navigator.locks.query();
      const lock=state.held.find(item=>item.name.startsWith("chatplus-e2ee:"));
      if(!lock)return false;
      return navigator.locks.request(lock.name,{ifAvailable:true},candidate=>candidate===null);
    });
    assert.equal(blocked,true,"Concurrent tab cannot acquire the live account lock");
  }finally{await competing.close();}
  // Each ceremony performs many authenticated directory and signature checks.
  // Start distinct scenarios in separate rate-limit windows without retrying actions.
  const nextWindow = () => new Promise(resolve => setTimeout(resolve, 61000));
  const negativeFlow=await compareFlow();
  await advance(a,"Values do not match","Verification cancelled");
  await advance(b,"Refresh verification","Verification cancelled");
  for(const page of [a,b]){
    assert.equal(await button(page,"Values match").count(),0,"Cancelled flow cannot confirm");
    assert.equal(await panel(page).getByText("Native SDK verification completed",{exact:true}).count(),0);
  }
  await closePair();
  await nextWindow();
  await openPair();
  const positiveFlow=await compareFlow();
  assert.notEqual(positiveFlow,negativeFlow,"Fresh verification must not reuse cancelled transaction ID");
  const acknowledge=page=>panel(page).getByLabel("I independently compared these values with the other person.");
  await acknowledge(a).check();
  await advance(a,"Values match","Waiting for the peer to confirm");
  await advance(b,"Refresh verification","Compare the values independently");
  assert.equal(await button(b,"Values match").isEnabled(),false);
  await acknowledge(b).check();
  await press(b,"Values match");
  await advance(a,"Refresh verification","Native SDK verification completed");
  if(await button(b,"Refresh verification").isVisible())await press(b,"Refresh verification");
  await status(b,"Native SDK verification completed");
  await closePair();
  await nextWindow();
  // An aborted read is safe to simulate after terminal drain: it never
  // mutates the handshake. The controller must close rather than auto-retry.
  await openPair();
  let aborted=0;
  const failPull=async route=>{
    if(route.request().postDataJSON()?.action==="pull"){
      aborted++;
      await route.abort("failed");
    }else await route.continue();
  };
  await a.route("**/api/e2ee/sas",failPull);
  try{
    await press(a,"Refresh verification");
    await panel(a).getByRole("alert").waitFor({state:"visible",timeout});
    assert.equal(aborted,1,"Interrupted read must not be automatically retried");
    assert.equal(await button(a,"Request verification").count(),0);
    assert.equal(await button(a,"Values match").count(),0);
  }finally{await a.unroute("**/api/e2ee/sas",failPull);}
  await closePair();
  // Lose the response AFTER the server accepts a signed request. Do not
  // replay the ambiguous native transition. The peer can cancel it, and a
  // fresh initiator controller can acknowledge only the signed cancellation.
  await openPair();
  let committed=0,attempts=0;
  const loseCommittedRequest=async route=>{
    const payload=route.request().postDataJSON();
    if(payload.action!=="send"||payload.event?.type!=="m.key.verification.request")return route.continue();
    attempts++;
    const response=await route.fetch({maxRedirects:0});
    assert.equal(response.status(),202,"Lost-response fixture must commit first");
    committed++;
    await route.abort("failed");
  };
  await a.route("**/api/e2ee/sas",loseCommittedRequest);
  try{
    await press(a,"Request verification");
    await panel(a).getByRole("alert").waitFor({state:"visible",timeout});
    assert.equal(committed,1);
    assert.equal(attempts,1,"Ambiguous committed verification request must not be replayed");
    assert.equal(await button(a,"Values match").count(),0);
  }finally{await a.unroute("**/api/e2ee/sas",loseCommittedRequest);}
  await advance(b,"Refresh verification","Incoming verification request");
  await advance(b,"Cancel verification","Verification cancelled");
  await closePair();
  // Reload creates a fresh controller rather than restoring ephemeral state.
  await a.reload({waitUntil:"domcontentloaded"});
  await selectPeer(alice,bob);
  await click(a,"Interactive device verification");
  await status(a,"Verification cancelled");
  await settled(a);
  await button(a,"Close verification").click({timeout});
  await panel(a).waitFor({state:"hidden",timeout});
  await openPair();
  await closePair();
  console.log("PASS: authenticated native SAS mismatch cancellation, new transaction, independent confirmation, concurrent-tab lock, interrupted read and committed-request loss recovery.");
}
async function prepare(account){
  await click(account.page,"Prepare peer sessions");
  await waitText(account.page,/Peer sessions prepared\.|No missing peer sessions\./);
}
async function rotate(account,peer){
  await click(account.page,"Rotate and exchange test room key");
  await waitText(account.page,/Rotated experimental room key queued/);
  await click(peer.page,"Retrieve test events");
  await waitText(peer.page,/1 encrypted test event\(s\) processed and acknowledged/);
}
// CI only. Exercise real browser signatures, Redis and two separate crypto stores.
// The withdrawal scenario and permanent scenario use separate local accounts.
async function verifyDirectPreparation(alice,bob,base,disposableRedis){
  assert.equal(base,"http://localhost:3102");
  const a=alice.page,b=bob.page;
  const proposal=/I agree to prepare encrypted messaging/;
  const approval=/I approve this preparation snapshot only/;
  const refresh=async(page,expected)=>{
    await click(page,"Refresh consent status");
    await waitText(page,expected);
  };
  const action=async(page,name,expected)=>{
    await click(page,name);
    const alert=page.locator('section[aria-labelledby="encryption-devices-heading"] [role="alert"]').first();
    const success=page.getByText(expected).first();
    await success.or(alert).first().waitFor({state:"visible",timeout});
    if(await alert.isVisible()){
      // Classify known failures without emitting raw errors, credentials or packet data.
      const category=await alert.evaluate(node=>{
        const msg=node.textContent||"";
        return ["Rotate and exchange","SDK rotated","Invalid","Current","Unexpected","Device","Direct preparation changed","Compared recipient","Peer discarded","Register","unrecognized_keys","invalid_type","invalid_string","too_big","Failed to","session","challenge","key","identity","room","encrypt","operation"].find(label=>msg.includes(label))||"unknown";
      });
      console.error("Direct setup stage failed",name,category);
      throw Error("Direct setup failed");
    }
    await success.waitFor({timeout});
  };
  await refresh(a,"No active proposal");
  await action(a,"Prepare existing friendship",/Direct setup is available/);
  assert.equal(await a.getByRole("button",{name:"Prepare existing friendship"}).count(),0);
  await a.getByRole("checkbox",{name:proposal}).check();
  await action(a,"Propose encryption","Waiting for peer approval");
  await refresh(b,"Peer has proposed encryption");
  await b.getByRole("checkbox",{name:proposal}).check();
  await action(b,"Accept proposal","Separate direct-room preparation");
  await refresh(a,"Separate direct-room preparation");
  for(const page of [a,b]){
    assert.ok(await page.getByRole("checkbox",{name:approval}).isDisabled());
    await page.getByRole("list",{name:"Direct chat setup steps"}).waitFor();
  }
  await prepare(alice);
  const exchange=page=>action(page,"Exchange direct preparation keys",/Separate direct preparation room key queued/);
  const receive=page=>action(page,"Retrieve direct preparation keys",/^[12] direct preparation key event\(s\) processed and acknowledged/);
  await exchange(a);
  await receive(b);
  await prepare(bob);
  await exchange(b);
  await receive(a);
  // Finish both rotations before either challenge. A rotation changes the epoch.
  for(const [sender,recipient] of [[a,b],[b,a]]){
    await action(sender,"Challenge direct preparation session",/Direct preparation challenge queued/);
    await receive(recipient);
    await receive(sender);
    await action(sender,"Check direct preparation confirmations",/1 of 1 peer and 0 of 0 sibling device/);
    await action(sender,"Submit signed direct-room readiness",/Mutual consent recorded/);
  }
  await refresh(a,/Server checks passed at last refresh/);
  for (const page of [a,b]){
    const readiness=page.getByText("Signed readiness from every device",{exact:true}).locator("..");
    await readiness.getByText("Pass",{exact:true}).waitFor({timeout});
    await page.getByRole("checkbox",{name:approval}).check();
    await action(page,"Approve preparation snapshot",page===a?/Preparation approval recorded/:/Both participants approved/);
    assert.equal(await page.getByRole("button",{name:"Approve irreversible staging cutover"}).count(),disposableRedis?1:0);
  }
  const chatId=[alice.id,bob.id].sort().join("--");
  const status=await responseJson(await alice.context.request.get(base+"/api/e2ee/conversation-status?chatId="+encodeURIComponent(chatId)),200,"Conversation status");
  assert.equal(status.mode,"legacy");
  assert.equal(status.encryptionActive,false);
  assert.ok(!status.directPilot);
  if(disposableRedis){
    assert.equal(process.env.CHATAPP_DISPOSABLE_CI_PAIR,[alice.id,bob.id].join(","));
    const confirm=page=>page.getByRole("checkbox",{name:/I explicitly approve permanently blocking plaintext/}).check();
    const commit="Approve irreversible staging cutover";
    await refresh(a,/Peer approval: recorded/);
    await confirm(a);
    await action(a,commit,/Irreversible staging approval recorded/);
    const query=base+"/api/e2ee/conversation-status?chatId="+encodeURIComponent(chatId);
    const read=async actor=>responseJson(await actor.context.request.get(query,{maxRedirects:0}),200,"Direct status");
    assert.equal((await read(bob)).mode,"legacy");
    await refresh(b,/Your cutover approval: pending · Peer: recorded/);
    await confirm(b);
    await action(b,commit,/Staging pilot reserved permanently/);
    const active=await read(alice);
    assert.equal(active.mode,"reserved");
    assert.ok(active.directPilot?.activationId);
    assert.equal((await read(bob)).directPilot?.activationId,active.directPilot.activationId);
    await verifyDirectDelivery(disposableRedis,alice,bob,base,chatId,active.directPilot.activationId);
    return;
  }
  await action(b,"Withdraw consent","No active proposal");
  await refresh(a,"No active proposal");
  assert.equal(await a.getByRole("checkbox",{name:approval}).count(),0);
  console.log("PASS: two-browser direct key exchange, signed readiness, bilateral preparation and withdrawal without activation.");
}

async function verifyDirectDelivery(redis,alice,bob,base,chatId,activationId){
  const reverse=chatId.split("--").reverse().join("--");
  for(const actor of [alice,bob])for(const id of [chatId,reverse]){
    const denied=await actor.context.request.post(base+"/api/message/send",{
      headers:{origin:base},data:{chatId:id,text:"synthetic blocked write"},maxRedirects:0
    });
    assert.equal(denied.status(),409);
    assert.match(await denied.text(),/plaintext writes are disabled/);
  }
  console.log("PASS: both approvals required and both plaintext aliases blocked.");
  // The disposable journey performs enrollment and both key exchanges in
  // one burst. Stop background polling and let the 120-second directory
  // window expire before exercising delivery, reloads and the second tab.
  assert.equal(base,"http://localhost:3102");
  await Promise.all([alice.page,bob.page].map(page=>page.goto("about:blank")));
  await new Promise(resolve=>setTimeout(resolve,121000));
  const url=base+"/dashboard/chats/"+chatId;
  const first="synthetic-direct-"+randomUUID();
  const reply="synthetic-reply-"+randomUUID();
  const pages=[alice.page,bob.page];
  const errors=[];
  let leak=false;
  for(const page of pages){
    page.on("response",response=>{
      if(response.url().startsWith(base+"/api/e2ee/")&&response.status()>=400)errors.push(response.status());
    });
    page.on("request",req=>{
      if([first,reply].some(value=>req.url().includes(value)||req.postData()?.includes(value)))leak=true;
    });
  }
  await verifyDirectLeg(redis,alice,bob,base,url,activationId,first,true);
  await verifyDirectLeg(redis,bob,alice,base,url,activationId,reply,false);
  await verifyQueuedRetry(alice,base,url);
  // Reload can render history before the last device lookup finishes. Stop
  // polling on both pages before cleanup revokes either fixture device.
  // Keep their browser contexts open for authenticated revocation checks.
  await Promise.all(pages.map(page=>page.locator('form[aria-busy="false"] #main-chat-test-message').waitFor({timeout})));
  await Promise.all(pages.map(page=>page.close()));
  assert.deepEqual(errors,[],"Unexpected encrypted API error during direct delivery or reload");
  assert.equal(leak,false);
  // Only the disposable loopback cutover reaches this point. Reopen the
  // same profile (including its local device) after server revocation.
  assert.equal(base,"http://localhost:3102");
  await revokeCreated(alice,base,true);
  const remaining=await bob.context.newPage();
  try{
    await remaining.goto(url);
    await remaining.locator('form[aria-busy="false"] #main-chat-test-message').waitFor({timeout});
    await waitText(remaining,/Encrypted message unavailable/);
    await waitText(remaining,reply);
    assert.equal(await remaining.getByText(first,{exact:true}).count(),0);
    console.log("PASS: recipient reload hides earlier revoked-device content and retains the recipient's own reply.");
  }finally{await remaining.close();}
  const revoked=await alice.context.newPage();
  const encryptedCalls=[];
  revoked.on("request",request=>{
    const path=new URL(request.url()).pathname;
    if(request.method()==="POST"&&["/api/e2ee/direct-messages","/api/e2ee/device-events"].includes(path))encryptedCalls.push(path);
  });
  try{
    await revoked.goto(url);
    const denied="Encrypted history or readiness unavailable. Retry after checking your device and session.";
    await waitText(revoked,denied);
    await revoked.locator('form[aria-busy="false"] #main-chat-test-message').waitFor({timeout});
    await revoked.getByLabel("Synthetic test message",{exact:true}).fill("synthetic revoked browser");
    assert.equal(await revoked.getByRole("button",{name:"Encrypt and send pilot message",exact:true}).isDisabled(),true);
    assert.equal(await revoked.getByRole("button",{name:"Retry encrypted message",exact:true}).isDisabled(),true);
    assert.equal(await revoked.getByText(first,{exact:true}).count(),0);
    assert.equal(await revoked.getByText(reply,{exact:true}).count(),0);
    assert.deepEqual(encryptedCalls,[]);
  }finally{await revoked.close();}
  console.log("PASS: direct delivery, ciphertext audit, reload and revoked browser restrictions.");
}

// Only the loopback disposable journey uses this check. Interrupt one request
// before it reaches the local server. A second tab must recover the saved
// event, ask for its receipt, and wait for an explicit retry.
async function verifyQueuedRetry(account,base,url){
  assert.equal(base,"http://localhost:3102");
  const first=account.page;
  const endpoint=base+"/api/e2ee/direct-messages";
  let interrupted,received=0,attempts=0;
  const intercept=async route=>{
    const body=route.request().postDataJSON();
    if(body.action==="receipt")received++;
    if(body.action==="send"){
      attempts++;
      if(!interrupted){interrupted=body;return route.abort();}
    }
    return route.continue();
  };
  const other=await account.context.newPage();
  try{
    await account.context.route(endpoint,intercept);
    await waitText(first,"Ready for synthetic direct pilot text.");
    await first.getByLabel("Synthetic test message",{exact:true}).fill("queue-check-"+randomUUID());
    await click(first,"Encrypt and send pilot message");
    await waitText(first,"Encrypted outbox: 1 pending.");
    assert.ok(interrupted);
    assert.equal(attempts,1);
    await other.goto(url);
    await waitText(other,"Encrypted outbox: 1 pending.");
    await other.locator('form[aria-busy="false"] #main-chat-test-message').waitFor({timeout});
    assert.ok(received>0,"Expected a receipt check for the pending event");
    assert.equal(attempts,1,"Opening another tab should only read receipts");
    const confirmed=other.waitForResponse(r=>r.url()===endpoint&&r.request().postDataJSON().action==="send",{timeout});
    const [response]=await Promise.all([confirmed,click(other,"Retry encrypted message")]);
    const saved=response.request().postDataJSON();
    assert.equal(response.status(),202);
    assert.ok(saved.eventId===interrupted.eventId&&saved.content.ciphertext===interrupted.content.ciphertext);
    await waitText(other,"Ready for synthetic direct pilot text.");
    assert.equal(attempts,2);
    await waitForDirectIdle(first);
    await first.reload();
    await waitText(first,"Ready for synthetic direct pilot text.");
    assert.equal(attempts,2);
    console.log("PASS: two tabs, one explicit retry and one original encrypted event.");
  }finally{
    await account.context.unroute(endpoint,intercept);
    await other.close();
  }
}

// Rendering a message can precede the final trust and composer checks.
// Let those finish before a deliberate navigation interrupts the page.
async function waitForDirectIdle(page){
  await page.locator('form[aria-busy="false"] #main-chat-test-message').waitFor({timeout});
  await page.waitForLoadState("networkidle",{timeout});
}

async function verifyDirectLeg(redis,author,reader,base,url,activationId,sentinel,openChat){
  const sender=author.page,recipient=reader.page;
  if(openChat)await sender.goto(url);
  const ready="Ready for synthetic direct pilot text.";
  await waitText(sender,ready).catch(async error=>{
    const category=await sender.evaluate(()=>{
      const text=document.body.innerText;
      return ["Conversation reserved","Compare every","Rotate","Refresh","Checking","Unable","Ready","Recover","key","session","Unavailable"].find(value=>text.includes(value))||"unknown";
    });
    console.error("Composer failure",category);
    throw error;
  });
  await waitForDirectIdle(sender);
  await sender.getByLabel("Synthetic test message",{exact:true}).fill(sentinel);
  const accepted=sender.waitForResponse(response=>{
    const request=response.request();
    return response.url()===base+"/api/e2ee/direct-messages"&&request.method()==="POST"&&request.postDataJSON().action==="send";
  },{timeout});
  const [response]=await Promise.all([accepted,click(sender,"Encrypt and send pilot message")]);
  const receipt=await responseJson(response,202,"Direct send");
  const send=response.request().postDataJSON();
  assert.equal(receipt.eventId,send.eventId);
  const room=digest(["direct",base,send.roomId,activationId]);
  const field=digest([author.id,author.deviceId,send.eventId]);
  const raw=await redis.hget("staging:e2ee:direct-messages:"+room,field);
  assert.ok(raw&&!JSON.stringify(raw).includes(sentinel));
  const stored=typeof raw==="string"?JSON.parse(raw):raw;
  assert.ok(stored.content.ciphertext);
  assert.equal(stored.content.ciphertext,send.content.ciphertext);
  assert.equal(stored.content.algorithm,"m.megolm.v1.aes-sha2");
  await waitForDirectIdle(sender);
  if(!openChat)await waitForDirectIdle(recipient);
  await recipient.goto(url);
  await waitText(recipient,sentinel);
  await waitForDirectIdle(recipient);
  await recipient.reload();
  await waitText(recipient,sentinel);
  await waitForDirectIdle(recipient);
}

async function requestMessage(account,base,payload){
  return account.context.request.post(base+endpoint,{headers:{origin:base},data:payload,maxRedirects:0});
}
async function revokeCreated(account,base,requiredDevice=false){
  if(!requiredDevice&&!account?.createdName)return;
  assert.ok(account?.createdName,"Missing test device name");
  const devices=await registry(account,base);
  const created=devices.find(d=>d.name===account.createdName&&d.revokedAt===null);
  if(!created){
    assert.ok(!requiredDevice,"Expected an active test device before the revocation check");
    return;
  }
  if(account.deviceId)assert.equal(created.deviceId,account.deviceId);
  const fresh=await account.refreshForRevocation?.();
  if(!fresh)return revokeAndVerify(account,base,created);
  try{
    assert.ok(fresh.id===account.id,"Refusing to revoke under a different account");
    await revokeAndVerify(fresh,base,created);
  }finally{
    await fresh.context.close();
  }
}
async function revokeAndVerify(account,base,created){
  const response=await account.context.request.post(base+"/api/e2ee/devices",{headers:{origin:base},data:{action:"revoke",deviceId:created.deviceId},maxRedirects:0});
  const result=await responseJson(response,200,"Fixture device cleanup");
  assert.equal(result.success,true);
  const devices=await registry(account,base);
  assert.ok(devices.some(d=>d.deviceId===created.deviceId&&Number.isSafeInteger(d.revokedAt)&&d.revokedAt>0),"Device revocation was not persisted");
  return devices;
}
async function auditStorage(redis,prefix,base,alice,bob,send,sentinel){
  const response=await alice.context.request.get(base+endpoint+"?peerAccountId="+encodeURIComponent(bob.id));
  assert.equal(response.status(),200);
  const context=await response.json();
  assert.equal(context.roomId,send.roomId,"Current friendship room must match the committed ciphertext");
  assert.ok(context.generation===""||/^[a-f0-9]{64}$/.test(context.generation),"Invalid friendship generation");
  const roomDigest=digest(context.generation?[base,...[alice.id,bob.id].sort(),context.generation]:[base,...[alice.id,bob.id].sort()]);
  const eventKey=digest([alice.id,alice.deviceId,send.eventId]);
  const raw=await redis.hget(prefix+"e2ee:experimental-messages:"+roomDigest,eventKey);
  assert.ok(raw,"Read-only Redis audit must find the committed ciphertext record");
  const record=typeof raw==="string"?JSON.parse(raw):raw;
  assert.equal(record.eventId,send.eventId);
  assert.equal(record.roomId,send.roomId);
  assert.equal(record.senderAccountId,alice.id);
  assert.equal(record.senderDeviceId,alice.deviceId);
  assert.equal(record.peerAccountId,bob.id);
  assert.ok(Number.isSafeInteger(record.sequence) && record.sequence > 0,"Invalid committed sequence");
  assert.equal(record.content.ciphertext,send.content.ciphertext);
  assert.equal(record.content.algorithm,"m.megolm.v1.aes-sha2");
  assert.ok(!JSON.stringify(record).includes(sentinel),"Synthetic plaintext leaked into persisted experimental history");
  assert.ok(!Object.hasOwn(record,"text")&&!Object.hasOwn(record.content,"body"),"Plaintext fields stored");
  return record.sequence;
}
async function main(){
  const { Redis } = require("@upstash/redis");
  const base=validateStagingOrigin();
  assert.equal(process.env.GITHUB_REF_NAME,"staging","E2EE authenticated validation is staging-branch only");
  assert.equal(process.env.CHATAPP_E2EE_CONFIRMATION,"dedicated-e2ee-fixtures","Explicit dedicated fixture confirmation required");
  const prefix=required("CHATAPP_E2EE_REDIS_PREFIX");
  assert.equal(prefix,"staging:","Read-only storage audit must target the isolated staging namespace");
  const redisUrl=new URL(required("CHATAPP_E2EE_REDIS_REST_URL"));
  assert.ok(redisUrl.protocol==="https:"&&redisUrl.hostname.endsWith(".upstash.io")&&!redisUrl.username&&!redisUrl.password&&!redisUrl.search&&!redisUrl.hash&&redisUrl.pathname==="/","Expected dedicated Upstash HTTPS REST origin");
  const redis=new Redis({url:redisUrl.origin,token:required("CHATAPP_E2EE_REDIS_READONLY_TOKEN")});
  return runJourney(base,redis,prefix,login);
}

async function runJourney(base,redis,prefix,authenticate,scenario="staging"){
  const { chromium } = require("playwright");
  const browser=await chromium.launch({headless:true});
  let alice,bob,outsider,journeyFailed=false;
  const run="QA E2EE "+randomUUID();
  try{
    alice=await authenticate(browser,base,"ALICE");
    bob=await authenticate(browser,base,"BOB");
    outsider=await authenticate(browser,base,"OUTSIDER");
    assert.equal(new Set([alice.id,bob.id,outsider.id]).size,3,"Fixture accounts must be distinct");
    await checkFriends(alice,bob,base);
    await checkFriends(bob,alice,base);
    const outsiderFriends=await responseJson(await outsider.context.request.get(base+"/api/friends/list",{maxRedirects:0}),200,"Outsider friend list");
    assert.ok(Array.isArray(outsiderFriends)&&outsiderFriends.every(f=>f.id!==alice.id&&f.id!==bob.id),"Outsider must not be connected to either fixture");
    await ensureFixtures(alice,bob,base);
    await enroll(alice,base,run+" A");
    await enroll(bob,base,run+" B");
    if (scenario === "sas") return await verifySas(alice,bob,base);
    if (scenario === "staging") {
      if(process.env.CHATAPP_E2EE_VALIDATE_SAS==="true")await verifySas(alice,bob,base);
    }
    await compare(alice,bob);
    await compare(bob,alice);
    if(scenario==="cutover")return await verifyDirectPreparation(alice,bob,base,redis);
    if(scenario==="preparation")return await verifyDirectPreparation(alice,bob,base);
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
    await revokeCreated(bob,base,true);
    assert.equal((await requestMessage(bob,base,historyRequest)).status(),403,"Revoked device must not retrieve history");
    await alice.page.locator("#e2ee-test-text").fill("synthetic revoked-device check");
    await click(alice.page,"Encrypt and send test message");
    await waitText(alice.page,/Experimental message operation failed/);
    console.log("PASS: authenticated independent browsers, encrypted storage, lost-response retry, replay and outsider rejection, reload decryption, session rotation and revocation.");
  } catch (error) {
    journeyFailed=true;
    if (base === "http://localhost:3102") {
      // Map only known static messages to source lines. Never print page contents.
      const files = ["src/lib/e2ee/browser-enrollment.ts", "src/components/security/EncryptionDeviceSettings.tsx", "src/components/security/ExperimentalSasDialog.tsx", "src/lib/e2ee/device-event-contract.ts", "src/lib/e2ee/message-contract.ts"];
      const sources = files.map(file => require("node:fs").readFileSync(file, "utf8").split("\n"));
      for (const actor of [alice,bob]) {
        if (!actor) continue;
        const alerts = await actor.page.getByRole("alert").allTextContents().catch(() => []);
        for (const value of alerts) {
          if (!value.trim()) continue;
          const locations = sources.map(lines => lines.findIndex(line => line.includes(JSON.stringify(value.trim()))) + 1);
          console.error("Encryption UI alert source lines", locations, {
            wasm: /pointer|moved value|wasm|memory access|borrow|recursive use/i.test(value),
            schema: /invalid_type|invalid_format|unrecognized_keys|invalid_value|invalid_string|too_small|too_big/.test(value)
          });
        }
      }
    }
    throw error;
  }finally{
    let cleanupFailure;
    for(const account of [alice,bob]){
      try{await revokeCreated(account,base);}catch(error){
        console.error("Fixture cleanup failed",safeErrorName(error),failureLocation(error));
        cleanupFailure??=error;
      }
    }
    await browser.close();
    if(cleanupFailure&&!journeyFailed)throw cleanupFailure;
  }
}
// Never print Playwright call logs or response bodies, which may contain
// credentials or fixture data. Assertions intentionally use static labels.
// CI can only call the journey against an isolated loopback service. The
// staging CLI above still requires the dedicated origin and read-only Redis.
async function runLocalJourney(redis,authenticate,scenario){
  assert.ok(["messages","sas","preparation","cutover"].includes(scenario));
  assert.equal(process.env.CHATAPP_E2EE_VALIDATE_SAS,"true");
  assert.equal(process.env.GITHUB_ACTIONS,"true");
  assert.equal(process.env.NEXTAUTH_URL,"http://localhost:3102");
  const prefix=scenario==="cutover"?"staging:":"ci-passkeys:";
  assert.equal(process.env.REDIS_KEY_PREFIX,prefix);
  assert.equal(process.env.UPSTASH_REDIS_REST_URL,"http://127.0.0.1:8079");
  return runJourney("http://localhost:3102",redis,prefix,authenticate,scenario);
}
module.exports = { auditStorage, runLocalJourney, ensureFixtures, revokeCreated };
if (require.main === module) main().catch(error=>{
  console.error("Authenticated E2EE staging validation failed ("+safeErrorName(error)+"). Inspect the failing step without exposing credentials; revoke uniquely named QA devices if cleanup failed.", failureLocation(error));
  process.exitCode=1;
});
