// Isolated interoperability experiment. Not imported by ChatPlus runtime.
// Only synthetic identities and localhost; no credentials or external service.
import assert from "node:assert/strict";
import { stripTypeScriptTypes } from "node:module";
import { createServer } from "node:http";
import { readFile, copyFile, mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { chromium, firefox, webkit, devices } from "playwright";

// Import the exact application policy in this isolated dependency environment.
const policyDir = await mkdtemp(resolve(".policy-"));
await copyFile(new URL("../../src/lib/e2ee/device-policy.ts", import.meta.url), resolve(policyDir, "policy.mts"));
const policy = await import(pathToFileURL(resolve(policyDir, "policy.mts")).href);
await copyFile(new URL("../../src/lib/e2ee/prekey-policy.ts", import.meta.url), resolve(policyDir, "prekey-policy.mts"));
const prekeyPolicy = await import(pathToFileURL(resolve(policyDir, "prekey-policy.mts")).href);
await copyFile(new URL("../../src/lib/e2ee/device-event-contract.ts", import.meta.url), resolve(policyDir, "device-event-contract.mts"));
const eventContract = await import(pathToFileURL(resolve(policyDir, "device-event-contract.mts")).href);
await copyFile(new URL("../../src/lib/e2ee/message-contract.ts", import.meta.url), resolve(policyDir, "message-contract.mts"));
const messageContract = await import(pathToFileURL(resolve(policyDir, "message-contract.mts")).href);
await copyFile(new URL("../../src/lib/e2ee/sas-contract.ts", import.meta.url), resolve(policyDir, "sas-contract.mts"));
const sasContract = await import(pathToFileURL(resolve(policyDir, "sas-contract.mts")).href);
await copyFile(new URL("../../src/lib/e2ee/legacy-migration-contract.ts", import.meta.url), resolve(policyDir, "legacy-migration-contract.mts"));
const legacyMigration = await import(pathToFileURL(resolve(policyDir, "legacy-migration-contract.mts")).href);
// Run the actual browser journal opener, not a duplicate upgrade implementation.
const journalSource=await readFile(new URL("../../src/lib/e2ee/browser-enrollment.ts",import.meta.url),"utf8");
const journalConstants=journalSource.slice(journalSource.indexOf('const DB_NAME ='),journalSource.indexOf('const hex ='));
const journalOpen=journalSource.slice(journalSource.indexOf('function openDatabase():'),journalSource.indexOf('async function localRecord('));
const journalScript=journalConstants+journalOpen.replace('(): Promise<IDBDatabase>', '()')+"\n";
const journalIO = journalSource.slice(journalSource.indexOf("async function journalRead<T>"), journalSource.indexOf("async function journalWrite("));
assert.ok(journalIO.includes("async function journalUpdate("));
const journalTestScript = journalScript + stripTypeScriptTypes(journalIO);
// Load the actual store selector, snapshot and promotion code. The synthetic
// account directory is the only server dependency for these local operations.
const intakeSource = await readFile(new URL("../../src/lib/e2ee/native-intake.ts",import.meta.url),"utf8");
function excerpt(from, to) {
  const first=journalSource.indexOf(from), last=journalSource.indexOf(to, first);
  assert.ok(first>=0 && last>first, "missing browser fixture boundary: "+from);
  return journalSource.slice(first,last);
}
const intakeScript=journalTestScript+"\n"+stripTypeScriptTypes([
  intakeSource.replace(/^export /gm,""),
  excerpt("const hex =", "function openDatabase():"),
  excerpt("async function localRecord(", "async function request("),
  excerpt("type JournalEntries =", "export async function inspectBrowserIdentity("),
  'async function request(){ return globalThis.directory }',
].join("\n").replaceAll('import("@matrix-org/matrix-sdk-crypto-wasm")','import("/crypto/index.mjs")'));
const root = resolve("node_modules/@matrix-org/matrix-sdk-crypto-wasm");
const allowed = new Map([
  ["/crypto/index.mjs", ["index.mjs", "text/javascript"]],
  ["/crypto/pkg/matrix_sdk_crypto_wasm_bg.js", ["pkg/matrix_sdk_crypto_wasm_bg.js", "text/javascript"]],
  ["/crypto/pkg/matrix_sdk_crypto_wasm_bg.wasm", ["pkg/matrix_sdk_crypto_wasm_bg.wasm", "application/wasm"]],
]);
const server = createServer(async (req, res) => {
  if (req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    res.end("<!doctype html><title>ChatPlus isolated crypto fixture</title>");
    return;
  }
  const entry = allowed.get(req.url);
  if (!entry) { res.writeHead(404); res.end(); return; }
  try {
    const bytes = await readFile(resolve(root, entry[0]));
    res.writeHead(200, { "Content-Type": entry[1], "Cache-Control": "no-store" });
    res.end(bytes);
  } catch { res.writeHead(500); res.end(); }
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const origin = "http://127.0.0.1:" + server.address().port;
const alice = { user: "@alice:fixture.invalid", device: "ALICE_DEV", store: "fixture-alice" };
const bob = { user: "@bob:fixture.invalid", device: "BOB_DEV1", store: "fixture-bob" };
const outsider = { user: "@outsider:fixture.invalid", device: "OUTSIDER_DEV", store: "fixture-outsider" };
const room = "!direct:fixture.invalid";
const otherRoom = "!other:fixture.invalid";

async function boot(page, identity) {
  await page.goto(origin);
  return page.evaluate(async ({ user, device, store }) => {
    const sdk = await import("/crypto/index.mjs");
    await sdk.initAsync();
    // Fixed passphrase is ONLY for isolated disposable test stores.
    const machine = await sdk.OlmMachine.initialize(new sdk.UserId(user), new sdk.DeviceId(device), store, "fixture-only-passphrase");
    globalThis.fixture = { sdk, machine };
    return machine.identityKeys.ed25519.toBase64();
  }, identity);
}

async function publicIdentity(page, identity) {
  return page.evaluate(({ device }) => {
    const { machine } = globalThis.fixture;
    return { deviceId: device, name: "Fixture device", ed25519: machine.identityKeys.ed25519.toBase64(), curve25519: machine.identityKeys.curve25519.toBase64() };
  }, identity);
}

async function proveEnrollment(page, identity) {
  const device = policy.devicePublicSchema.parse(await publicIdentity(page, identity));
  const challenge = { userId: identity.user, authVersion: 2, origin: "https://fixture.invalid",
    challengeId: crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", ""), expiresAt: Date.now() + 120_000, device };
  const statement = policy.registrationStatement(challenge);
  const signature = await page.evaluate(async ({ statement, identity }) => {
    const { sdk, machine } = globalThis.fixture;
    const signatures = await machine.sign(statement);
    return signatures.getSignature(new sdk.UserId(identity.user), new sdk.DeviceKeyId("ed25519:" + identity.device)).toBase64();
  }, { statement, identity });
  assert.ok(policy.deviceRequestSchema.safeParse({ action: "register", challengeId: challenge.challengeId, signature }).success);
  assert.equal(policy.verifyDeviceRegistration(challenge, signature), true, "actual browser SDK signature must pass application policy");
  assert.equal(policy.verifyDeviceRegistration({ ...challenge, userId: "@other:fixture.invalid" }, signature), false);
  assert.equal(policy.verifyDeviceRegistration({ ...challenge, authVersion: 3 }, signature), false);
  assert.equal(policy.verifyDeviceRegistration({ ...challenge, device: { ...device, curve25519: Buffer.alloc(32, 9).toString("base64").replace(/=+$/, "") } }, signature), false);
  return device;
}

// Simulates an independent, authenticated human comparison channel in the fixture.
// Do not use the key directory itself as the verification source in production.
async function comparePeerIdentity(page, identity, expected) {
  return page.evaluate(async ({ identity, expected }) => {
    const { sdk, machine } = globalThis.fixture;
    const peer = await machine.getDevice(new sdk.UserId(identity.user), new sdk.DeviceId(identity.device));
    if (!peer || peer.ed25519Key?.toBase64() !== expected.ed25519 || peer.curve25519Key?.toBase64() !== expected.curve25519) return false;
    await peer.setLocalTrust(sdk.LocalTrust.Verified);
    return peer.isLocallyTrusted();
  }, { identity, expected });
}

async function upload(page) {
  return page.evaluate(async () => {
    const { sdk, machine } = globalThis.fixture;
    const req = (await machine.outgoingRequests()).find(r => r.type === sdk.RequestType.KeysUpload);
    if (!req) throw new Error("Missing device-key upload request");
    const body = JSON.parse(req.body);
    if (!body.device_keys || !Object.keys(body.one_time_keys || {}).length) throw new Error("Missing device/prekeys");
    await machine.markRequestAsSent(req.id, req.type, JSON.stringify({
      one_time_key_counts: { signed_curve25519: Object.keys(body.one_time_keys).length },
    }));
    return body;
  });
}

async function learn(page, identity, bundle) {
  await page.evaluate(async ({ identity, keys }) => {
    const { sdk, machine } = globalThis.fixture;
    const req = machine.queryKeysForUsers([new sdk.UserId(identity.user)]);
    await machine.markRequestAsSent(req.id, req.type, JSON.stringify({
      device_keys: { [identity.user]: { [identity.device]: keys } }, failures: {},
    }));
  }, { identity, keys: bundle.device_keys });
}

async function establish(sender, receiver, recipient, bundle, senderIdentity, deliver) {
  const claim = await sender.evaluate(async user => {
    const { sdk, machine } = globalThis.fixture;
    const req = await machine.getMissingSessions([new sdk.UserId(user)]);
    if (!req) throw new Error("Missing Olm claim");
    return { id: req.id, type: req.type, body: JSON.parse(req.body) };
  }, recipient.user);
  assert.ok(claim.body.one_time_keys[recipient.user][recipient.device]);
  const [id, key] = Object.entries(bundle.one_time_keys)[0];
  await sender.evaluate(async ({ claim, recipient, id, key }) => {
    await globalThis.fixture.machine.markRequestAsSent(claim.id, claim.type, JSON.stringify({
      one_time_keys: { [recipient.user]: { [recipient.device]: { [id]: key } } }, failures: {},
    }));
  }, { claim, recipient, id, key });
  const packets = await sender.evaluate(async ({ recipient, room }) => {
    const { sdk, machine } = globalThis.fixture;
    const settings = new sdk.EncryptionSettings();
    settings.historyVisibility = sdk.HistoryVisibility.Joined;
    // Fixture deliberately permits unverified test devices. NEVER copy this
    // trust policy to production. Human verification is a separate blocker.
    const requests = await machine.shareRoomKey(new sdk.RoomId(room), [new sdk.UserId(recipient.user)], settings);
    return requests.map(req => ({ id: req.id, type: req.type, event: req.event_type, body: JSON.parse(req.body) }));
  }, { recipient, room });
  assert.ok(packets.length > 0, "room key must be shared through Olm");
  for (const packet of packets) {
    assert.equal(packet.event, "m.room.encrypted");
    const encrypted = packet.body.messages[recipient.user]?.[recipient.device];
    assert.ok(encrypted, "room key delivery must target recipient device");
    assert.equal(encrypted.algorithm, "m.olm.v1.curve25519-aes-sha2");
    if (deliver) await deliver({sender:senderIdentity.user,type:packet.event,content:encrypted});
    else await receiver.evaluate(async ({ packet, encrypted, senderIdentity }) => {
      const { sdk, machine } = globalThis.fixture;
      await machine.receiveSyncChanges(JSON.stringify([{
        sender: senderIdentity.user, type: packet.event, content: encrypted,
      }]), new sdk.DeviceLists(), new Map(), undefined);
    }, { packet, encrypted, senderIdentity });
    await sender.evaluate(async ({ id, type }) => {
      await globalThis.fixture.machine.markRequestAsSent(id, type, "{}");
    }, packet);
  }
}

async function encrypt(page, body, eventId) {
  return page.evaluate(async ({ body, eventId, room, sender }) => {
    const { sdk, machine } = globalThis.fixture;
    const content = JSON.parse(await machine.encryptRoomEvent(new sdk.RoomId(room), "m.room.message", JSON.stringify({ msgtype: "m.text", body })));
    return { type: "m.room.encrypted", event_id: eventId, sender, origin_server_ts: Date.now(), content };
  }, { body, eventId, room, sender: alice.user });
}

async function decrypt(page, event, roomId = room) {
  return page.evaluate(async ({ event, roomId }) => {
    const { sdk, machine } = globalThis.fixture;
    const result = await machine.decryptRoomEvent(JSON.stringify(event), new sdk.RoomId(roomId),
      new sdk.DecryptionSettings(sdk.TrustRequirement.Untrusted));
    return JSON.parse(result.event).content.body;
  }, { event, roomId });
}

// Native Matrix SAS interoperability, using only disposable local browsers.
// No application trust is granted by this fixture. The test driver stands in
// for two human decisions; never automatically compare/confirm in production.
async function exerciseNativeSas(a,b,{cancel}){
  const prefix="m.key.verification.";
  const expectedTypes=new Set(["request","ready","start","accept","key","mac","done","cancel"].map(s=>prefix+s));
  let flow;
  async function relay(from,to,sender,recipient,packet,expected,mark=false){
    assert.ok(packet,"Expected native SDK verification request");
    assert.equal(packet.event_type,prefix+expected);
    assert.ok(expectedTypes.has(packet.event_type));
    const body=JSON.parse(packet.body);
    assert.deepEqual(Object.keys(body.messages),[recipient.user]);
    assert.deepEqual(Object.keys(body.messages[recipient.user]),[recipient.device]);
    const content=body.messages[recipient.user][recipient.device];
    assert.equal(content.transaction_id,flow,"Native SAS transaction must remain bound to this flow");
    // Include the native event type, not its cryptographic values, in errors.
    let checked;
    try {
      checked=sasContract.extractSasEvent(packet,recipient.user,recipient.device,flow,sender.device);
    } catch (cause) {
      const issues=Array.isArray(cause?.issues)?cause.issues.map(issue=>({code:issue.code,path:issue.path})):undefined;
      throw new Error("Native SAS transport contract rejected "+packet.event_type+(issues?": "+JSON.stringify(issues):"" ));
    }
    assert.deepEqual(checked.content,content,"Real SDK packet must survive the application transport contract unchanged");
    await to.evaluate(async ({sender,type,content})=>{
      const {sdk,machine}=globalThis.fixture;
      await machine.receiveSyncChanges(JSON.stringify([{sender:sender.user,type,content}]),new sdk.DeviceLists(),new Map());
    },{sender,type:packet.event_type,content});
    if(mark)await from.evaluate(async id=>{const {sdk,machine}=globalThis.fixture;await machine.markRequestAsSent(id,sdk.RequestType.ToDevice,"{}");},packet.id);
  }
  const initial=await a.evaluate(async recipient=>{
    const {sdk,machine}=globalThis.fixture;
    const device=await machine.getDevice(new sdk.UserId(recipient.user),new sdk.DeviceId(recipient.device));
    if(!device||device.isLocallyTrusted())throw Error("SAS must start with a known but untrusted device");
    const [request,packet]=await device.requestVerification([sdk.VerificationMethod.SasV1]);
    return {flow:request.flowId,packet:{id:packet.id,event_type:packet.event_type,body:packet.body}};
  },bob);
  flow=initial.flow;
  assert.match(flow,/^[a-f0-9]+$/);
  await relay(a,b,alice,bob,initial.packet,"request");
  const ready=await b.evaluate(({flow,sender})=>{
    const {sdk,machine}=globalThis.fixture;
    const request=machine.getVerificationRequest(new sdk.UserId(sender.user),flow);
    if(!request||request.otherDeviceId?.toString()!==sender.device||request.isDone()||request.isCancelled())throw Error("Invalid incoming SAS request");
    const packet=request.acceptWithMethods([sdk.VerificationMethod.SasV1]);
    return {id:packet.id,event_type:packet.event_type,body:packet.body};
  },{flow,sender:alice});
  await relay(b,a,bob,alice,ready,"ready");
  const start=await b.evaluate(async ({flow,sender})=>{
    const {sdk,machine}=globalThis.fixture;
    const request=machine.getVerificationRequest(new sdk.UserId(sender.user),flow);
    const result=await request.startSas();
    if(!result)throw Error("SAS start failed");
    const [sas,packet]=result;
    if(sas.otherDeviceId.toString()!==sender.device)throw Error("Unexpected SAS peer");
    return {id:packet.id,event_type:packet.event_type,body:packet.body};
  },{flow,sender:alice});
  await relay(b,a,bob,alice,start,"start");
  const accept=await a.evaluate(({flow,sender})=>{
    const {sdk,machine}=globalThis.fixture;
    const sas=machine.getVerification(new sdk.UserId(sender.user),flow);
    if(!(sas instanceof sdk.Sas)||sas.otherDeviceId.toString()!==sender.device)throw Error("Unexpected SAS flow");
    const packet=sas.accept();
    return {id:packet.id,event_type:packet.event_type,body:packet.body};
  },{flow,sender:bob});
  await relay(a,b,alice,bob,accept,"accept");
  async function outgoing(page,recipient,event){
    return page.evaluate(async ({flow,recipient,event})=>{
      const {sdk,machine}=globalThis.fixture;
      const rows=(await machine.outgoingRequests()).filter(r=>r instanceof sdk.ToDeviceRequest&&r.event_type===event&&JSON.parse(r.body).messages[recipient.user]?.[recipient.device]?.transaction_id===flow);
      if(rows.length!==1)throw Error("Expected exactly one current-flow outgoing verification event");
      const packet=rows[0];
      return {id:packet.id,event_type:packet.event_type,body:packet.body};
    },{flow,recipient,event:prefix+event});
  }
  await relay(b,a,bob,alice,await outgoing(b,alice,"key"),"key",true);
  await relay(a,b,alice,bob,await outgoing(a,bob,"key"),"key",true);
  async function state(page,peer){
    return page.evaluate(async ({flow,peer})=>{
      const {sdk,machine}=globalThis.fixture;
      const sas=machine.getVerification(new sdk.UserId(peer.user),flow);
      const request=machine.getVerificationRequest(new sdk.UserId(peer.user),flow);
      const device=await machine.getDevice(new sdk.UserId(peer.user),new sdk.DeviceId(peer.device));
      if(!(sas instanceof sdk.Sas)||!request||!device||sas.otherDeviceId.toString()!==peer.device)throw Error("Unexpected SAS state");
      return {emoji:Array.from(sas.emojiIndex()||[]),decimals:Array.from(sas.decimals()||[]),present:sas.canBePresented(),confirmed:sas.haveWeConfirmed(),done:sas.isDone()&&request.isDone(),cancelled:sas.isCancelled()&&request.isCancelled(),trusted:device.isLocallyTrusted()};
    },{flow,peer});
  }
  const beforeA=await state(a,bob),beforeB=await state(b,alice);
  assert.equal(beforeA.present,true);
  assert.equal(beforeB.present,true);
  assert.equal(beforeA.emoji.length,7);
  assert.equal(beforeA.decimals.length,3);
  assert.deepEqual(beforeA.emoji,beforeB.emoji);
  assert.deepEqual(beforeA.decimals,beforeB.decimals);
  for(const before of [beforeA,beforeB]){
    assert.equal(before.confirmed,false);
    assert.equal(before.done,false);
    assert.equal(before.trusted,false,"Presentation is not verification");
  }
  if(cancel){
    const packet=await a.evaluate(({flow,peer})=>{
      const {sdk,machine}=globalThis.fixture;
      const sas=machine.getVerification(new sdk.UserId(peer.user),flow);
      const packet=sas.cancelWithCode("m.mismatched_sas");
      return {id:packet.id,event_type:packet.event_type,body:packet.body};
    },{flow,peer:bob});
    await relay(a,b,alice,bob,packet,"cancel");
    for(const after of [await state(a,bob),await state(b,alice)]){
      assert.equal(after.cancelled,true);
      assert.equal(after.done,false);
      assert.equal(after.trusted,false,"Mismatch must not grant trust");
    }
    return;
  }
  async function confirm(page,peer){
    return page.evaluate(async ({flow,peer})=>{
      const {sdk,machine}=globalThis.fixture;
      const sas=machine.getVerification(new sdk.UserId(peer.user),flow);
      if(!sas.canBePresented()||sas.isCancelled()||sas.timedOut())throw Error("Cannot confirm current SAS");
      const requests=await sas.confirm();
      if(requests.some(r=>!(r instanceof sdk.ToDeviceRequest)))throw Error("Unexpected cross-signing or room upload");
      return requests.map(r=>({id:r.id,event_type:r.event_type,body:r.body}));
    },{flow,peer});
  }
  // In production this is two explicit independent human actions.
  const aConfirmed=await confirm(a,bob);
  assert.deepEqual(aConfirmed.map(r=>r.event_type),[prefix+"mac"]);
  await relay(a,b,alice,bob,aConfirmed[0],"mac");
  const one=await state(b,alice);
  assert.equal(one.done,false,"One-sided confirmation must not finish SAS");
  assert.equal(one.trusted,false);
  const bConfirmed=await confirm(b,alice);
  assert.deepEqual(bConfirmed.map(r=>r.event_type),[prefix+"mac",prefix+"done"]);
  await relay(b,a,bob,alice,bConfirmed[0],"mac");
  await relay(b,a,bob,alice,bConfirmed[1],"done");
  await relay(a,b,alice,bob,await outgoing(a,bob,"done"),"done",true);
  for(const after of [await state(a,bob),await state(b,alice)]){
    assert.equal(after.done,true);
    assert.equal(after.cancelled,false);
    assert.equal(after.trusted,true,"Native SAS completion must establish local device trust");
  }
}

async function journalUpgradeScenario(browser,options) {
  const context=await browser.newContext(options);
  try {
    const oldTab=await context.newPage(),newTab=await context.newPage();
    await Promise.all([oldTab.goto(origin),newTab.goto(origin)]);
    const oldValue={eventId:"synthetic-v3-record",content:{ciphertext:"opaque-fixture"}};
    await oldTab.evaluate(async value=>{
      const db=await new Promise((resolve,reject)=>{
        const req=indexedDB.open("chatplus-e2ee-local-devices",4);
        req.onupgradeneeded=()=>{
          req.result.createObjectStore("identities",{keyPath:"scope"});
          req.result.createObjectStore("identity-comparisons");
          req.result.createObjectStore("device-event-journal");
        };
        req.onsuccess=()=>resolve(req.result);
        req.onerror=()=>reject(req.error);
      });
      await new Promise((resolve,reject)=>{
        const tx=db.transaction(["device-event-journal","identities"],"readwrite");
        tx.objectStore("identities").put({scope:"legacy-test",deviceId:"synthetic-device",storeSecret:"fixture"});
        tx.objectStore("device-event-journal").put(value,"fixture");
        tx.oncomplete=resolve; tx.onerror=tx.onabort=()=>reject(tx.error);
      });
      globalThis.oldJournal=db;
    },oldValue);
    await newTab.addScriptTag({content:journalScript});
    await assert.rejects(newTab.evaluate(()=>openDatabase()),/Close other ChatPlus tabs/);
    await oldTab.evaluate(()=>globalThis.oldJournal.close());
    // A rejected blocked upgrade must not leak a connection or erase the old record.
    const migrated=await newTab.evaluate(async()=>{
      const db=await openDatabase();
      try{
        const value=await new Promise((resolve,reject)=>{
          const tx=db.transaction("device-event-journal","readonly");
          const req=tx.objectStore("device-event-journal").get("fixture");
          req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
        });
        return {version:db.version,value,stores:Array.from(db.objectStoreNames).sort()};
      }finally{db.close();}
    });
    assert.deepEqual(migrated,{version:5,value:oldValue,stores:["device-event-journal","identities","identity-comparisons"]});
    const legacy=await newTab.evaluate(async()=>{
      const db=await openDatabase();
      try {
        const row=await new Promise((resolve,reject)=>{
          const req=db.transaction("identities").objectStore("identities").get("legacy-test");
          req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
        });
        return {same:row.deviceId==="synthetic-device"&&row.storeSecret==="fixture",eligible:Number.isSafeInteger(row.priorHistoryBefore)};
      } finally {db.close()}
    });
    assert.deepEqual(legacy,{same:true,eligible:true});
    const oldResult=await oldTab.evaluate(()=>new Promise((resolve,reject)=>{
      const req=indexedDB.open("chatplus-e2ee-local-devices",4);
      req.onerror=()=>resolve(req.error.name);
      req.onsuccess=()=>{req.result.close();reject(Error("Obsolete writer reopened journal"));};
    }));
    assert.equal(oldResult,"VersionError");
    await checkReceiptTransaction(newTab);
  }finally{await context.close();}
}

// A synchronous cloning error on the final write must leave the intent
// intact. Check durable state in a new document after both outcomes.
async function checkReceiptTransaction(page) {
  const reopen = async () => {
    await page.reload();
    await page.addScriptTag({ content: journalTestScript });
  };
  const read = () => page.evaluate(async () => ({
    intent: (await journalRead("intent")) ?? null,
    receipt: (await journalRead("receipt")) ?? null,
    session: (await journalRead("session")) ?? null,
  }));
  await reopen();
  await page.evaluate(() => journalUpdate([["intent", "processing"]]));
  const failure = await page.evaluate(async () => {
    try {
      await journalUpdate([["receipt", "received"], ["intent", undefined], ["session", () => {}]]);
      return "unexpected success";
    } catch (error) { return error.name; }
  });
  assert.equal(failure, "DataCloneError");
  await reopen();
  assert.deepEqual(await read(), {intent: "processing", receipt: null, session: null});
  await page.evaluate(() => journalUpdate([["receipt", "received"], ["intent", undefined], ["session", "accepted"]]));
  await reopen();
  assert.deepEqual(await read(), {intent: null, receipt: "received", session: "accepted"});
}

async function isolatedIntakeScenario(browser,options) {
  const left=await browser.newContext(options),right=await browser.newContext(options);
  try {
    const a=await left.newPage(),b=await right.newPage();
    await boot(a,alice);
    await b.goto(origin);
    await b.addScriptTag({content:intakeScript});
    const recipient=await b.evaluate(async()=>{
      const sdk=await import("/crypto/index.mjs");
      await sdk.initAsync();
      const scope=await accountScope("fixture-receiver");
      const record=await localRecord(scope,true);
      const user="@u_"+scope+":chatplus.invalid";
      const machine=await sdk.OlmMachine.initialize(new sdk.UserId(user),new sdk.DeviceId(record.deviceId),activeStoreName(record),record.storeSecret);
      globalThis.fixture={sdk,machine};
      return {user,device:record.deviceId};
    });
    const identity=await publicIdentity(b,recipient);
    const directory={enabled:true,accountId:"fixture-receiver",authVersion:1,devices:[{...identity,revokedAt:null}]};
    const [aKeys,bKeys]=await Promise.all([upload(a),upload(b)]);
    await Promise.all([learn(a,recipient,bKeys),learn(b,alice,aKeys)]);
    await b.evaluate(d=>{fixture.machine.close();globalThis.directory=d},directory);
    let delivery;
    await establish(a,b,recipient,bKeys,alice,event=>{delivery=event});
    assert.ok(delivery);
    const message=await encrypt(a,"synthetic accepted message","$intake:fixture.invalid");
    const reopen=async()=>{
      await b.reload();
      await b.addScriptTag({content:intakeScript});
      return b.evaluate(async d=>{
        globalThis.directory=d;
        return withRegisteredBrowser("fixture-receiver",async(scope,identity,devices,machine)=>{
          const record=await localRecord(scope,false);
          if(record.priorHistoryBefore!==undefined)throw Error("New device received earlier-history eligibility");
          return {keys:(await machine.roomKeyCounts()).total, pending:!!record.pending, receipt:!!(await journalRead("accepted"))};
        });
      },directory);
    };
    const attempt=action=>b.evaluate(async ({event,action,room})=>{
      return withRegisteredBrowser("fixture-receiver",async(scope,identity,devices,original,version,at,begin)=>{
        const sdk=await import("/crypto/index.mjs");
        const tx=await begin();
        const output=await tx.machine.receiveSyncChangesMsc4186(JSON.stringify([event]),new sdk.DeviceLists(),new Map());
        if(output.length!==1||!(output[0] instanceof sdk.DecryptedToDeviceEvent))throw Error("Expected one native event");
        const received=JSON.parse(output[0].rawEvent);
        if(received.type!=="m.room_key"||received.content.room_id!==room)throw Error("Unexpected synthetic room");
        if(action==="stop")throw Error("Synthetic interruption");
        if(action==="close"){globalThis.staged=true;await new Promise(()=>{});}
        const entries=[["accepted",true]];
        if(action==="abort")entries.push(["invalid",()=>{}]);
        await tx.commit(entries);
      });
    },{event:delivery,action,room:action==="reject"?otherRoom:room});
    const before=await reopen();
    assert.deepEqual(before,{keys:0,pending:false,receipt:false});
    await assert.rejects(attempt("reject"),/Unexpected synthetic room/);
    assert.deepEqual(await reopen(),before);
    await assert.rejects(attempt("stop"),/Synthetic interruption/);
    assert.deepEqual(await reopen(),before);
    await assert.rejects(attempt("abort"),/clone|serializ|DataCloneError/i);
    assert.deepEqual(await reopen(),before);
    const interrupted=attempt("close").catch(()=>undefined);
    await b.waitForFunction(()=>globalThis.staged===true);
    assert.deepEqual(await reopen(),before);
    await interrupted;
    await attempt("accept");
    assert.deepEqual(await reopen(),{keys:1,pending:false,receipt:true});
    // A second promotion must preserve the first session and current identity.
    await b.evaluate(async()=>withRegisteredBrowser("fixture-receiver",async(scope,identity,devices,machine,version,at,begin)=>{
      const tx=await begin();
      await tx.commit([["second",true]]);
    }));
    assert.deepEqual(await reopen(),{keys:1,pending:false,receipt:true});
    const readable=await b.evaluate(async ({message,room})=>withRegisteredBrowser("fixture-receiver",async(scope,identity,devices,machine)=>{
      const sdk=await import("/crypto/index.mjs");
      const result=await machine.decryptRoomEvent(JSON.stringify(message),new sdk.RoomId(room),new sdk.DecryptionSettings(sdk.TrustRequirement.Untrusted));
      return JSON.parse(result.event).content.body==="synthetic accepted message";
    }),{message,room});
    assert.equal(readable,true);
  } finally { await left.close();await right.close() }
}

async function scenario(name, engine, options = {}) {
  const browser = await engine.launch();
  try {
    await isolatedIntakeScenario(browser,options);
    console.log(name+": native intake isolation, rollback and promotion PASS");
    await journalUpgradeScenario(browser,options);
    console.log(name+": IndexedDB upgrade, obsolete writer fence and atomic receipt commit PASS");
    const a = await (await browser.newContext(options)).newPage();
    const b = await (await browser.newContext(options)).newPage();
    const x = await (await browser.newContext(options)).newPage();
    // All pages use independent IndexedDB and WASM state.
    const [aKey, bKey, xKey] = await Promise.all([boot(a, alice), boot(b, bob), boot(x, outsider)]);
    assert.equal(new Set([aKey, bKey, xKey]).size, 3);
    const [aIdentity, bIdentity] = await Promise.all([proveEnrollment(a, alice), proveEnrollment(b, bob)]);
    const [aBundle, bBundle] = await Promise.all([upload(a), upload(b)]);
    for (const [bundle, identity, actor] of [[aBundle, aIdentity, alice], [bBundle, bIdentity, bob]]) {
      const validated = prekeyPolicy.initialKeyUploadSchema.parse(bundle);
      assert.equal(prekeyPolicy.verifyInitialKeyUpload(validated, {...identity, revokedAt:null}, actor.user), true, "actual SDK signed upload must validate");
      assert.equal(prekeyPolicy.verifyInitialKeyUpload(validated, {...identity, revokedAt:Date.now()}, actor.user), false);
      const altered = structuredClone(validated);
      const first = Object.keys(altered.one_time_keys)[0];
      altered.one_time_keys[first].key = Buffer.alloc(32, 11).toString("base64").replace(/=+$/, "");
      assert.equal(prekeyPolicy.verifyInitialKeyUpload(altered, {...identity, revokedAt:null}, actor.user), false);
    }
    // Exercise the real SDK replenishment request after simulated low inventory.
    const refill = await a.evaluate(async () => {
      const { sdk, machine } = globalThis.fixture;
      await machine.receiveSyncChanges("[]", new sdk.DeviceLists(), new Map([["signed_curve25519", 0]]));
      const pending = (await machine.outgoingRequests()).find(req => req instanceof sdk.KeysUploadRequest);
      if (!pending) throw new Error("SDK did not generate replacement prekeys");
      return JSON.parse(pending.body);
    });
    assert.ok(!refill.device_keys, "replenishment must not replace device identity");
    const parsedRefill = prekeyPolicy.refillUploadSchema.parse(refill);
    assert.equal(prekeyPolicy.verifyRefillUpload(parsedRefill, {...aIdentity,revokedAt:null}, alice.user), true);
    assert.ok(Object.keys(parsedRefill.one_time_keys || {}).length > 0);
    for (const keyId of Object.keys(parsedRefill.one_time_keys || {})) assert.ok(!Object.hasOwn(aBundle.one_time_keys,keyId));
    const changedRefill = structuredClone(parsedRefill);
    const firstNewId = Object.keys(changedRefill.one_time_keys)[0];
    changedRefill.one_time_keys[firstNewId].key = Buffer.alloc(32,19).toString("base64").replace(/=+$/,"");
    assert.equal(prekeyPolicy.verifyRefillUpload(changedRefill,{...aIdentity,revokedAt:null},alice.user),false);
    await learn(a, bob, bBundle);
    await learn(b, alice, aBundle);
    await exerciseNativeSas(a,b,{cancel:true});
    await exerciseNativeSas(a,b,{cancel:false});
    console.log(name+": native SAS mismatch cancellation, independent comparison and mutual verification PASS");
    assert.equal(await comparePeerIdentity(a, bob, { ...bIdentity, ed25519: aIdentity.ed25519 }), false, "mismatched independently obtained key must not be trusted");
    assert.equal(await comparePeerIdentity(a, bob, bIdentity), true);
    assert.equal(await comparePeerIdentity(b, alice, aIdentity), true);
    await establish(a, b, bob, bBundle, alice);
    // Real SDK Olm diagnostic following session establishment. No user text.
    const probeId = crypto.randomUUID().replaceAll("-", "");
    const diagnostic = await a.evaluate(async ({recipient,probeId}) => {
      const {sdk,machine}=globalThis.fixture;
      const device=await machine.getDevice(new sdk.UserId(recipient.user),new sdk.DeviceId(recipient.device));
      return JSON.parse(await device.encryptToDeviceEvent("io.chatplus.e2ee.probe.v1",{eventId:probeId,purpose:"transport-check"}));
    },{recipient:bob,probeId});
    const processed = await b.evaluate(async ({sender,diagnostic}) => {
      const {sdk,machine}=globalThis.fixture;
      const events=await machine.receiveSyncChangesMsc4186(JSON.stringify([{type:"m.room.encrypted",sender,content:diagnostic}]),new sdk.DeviceLists(),new Map());
      if(events.length!==1 || !(events[0] instanceof sdk.DecryptedToDeviceEvent)) throw new Error("Diagnostic decryption failed");
      return {raw:JSON.parse(events[0].rawEvent),senderKey:events[0].encryptionInfo.senderCurve25519Key};
    },{sender:alice.user,diagnostic});
    assert.equal(processed.raw.sender,alice.user);
    assert.equal(processed.raw.type,"io.chatplus.e2ee.probe.v1");
    assert.deepEqual(processed.raw.content,{eventId:probeId,purpose:"transport-check"});
    assert.equal(processed.senderKey,aIdentity.curve25519);
    console.log(name + ": native Olm diagnostic roundtrip PASS");

    const first = "fixture confidential " + crypto.randomUUID();
    const second = "fixture second " + crypto.randomUUID();
    const e1 = await encrypt(a, first, "$first:fixture.invalid");
    const e2 = await encrypt(a, second, "$second:fixture.invalid");
    assert.equal(e1.content.algorithm, "m.megolm.v1.aes-sha2");
    assert.ok(e1.content.ciphertext);
    assert.ok(!JSON.stringify(e1).includes(first));
    assert.notEqual(e1.content.ciphertext, e2.content.ciphertext);
    await assert.rejects(decrypt(x, e1), "unrelated device must not decrypt");
    await assert.rejects(decrypt(b, e1, otherRoom), "wrong room must not decrypt");
    const tampered = structuredClone(e1);
    const ct = tampered.content.ciphertext;
    const middle = Math.floor(ct.length / 2);
    tampered.content.ciphertext = ct.slice(0, middle) + (ct[middle] === "A" ? "B" : "A") + ct.slice(middle + 1);
    await assert.rejects(decrypt(b, tampered), "altered ciphertext must fail");
    assert.equal(await decrypt(b, e2), second, "later message first");
    assert.equal(await decrypt(b, e1), first, "out-of-order earlier message");
    const testRoom="!chatplus-test-"+"a".repeat(64)+":chatplus.invalid";
    async function rotateAndShare(targetRoom=testRoom) {
      const requests=await a.evaluate(async ({testRoom,recipient})=>{
        const {sdk,machine}=globalThis.fixture;
        machine.roomKeyRequestsEnabled=false;
        machine.roomKeyForwardingEnabled=false;
        const roomId=new sdk.RoomId(testRoom);
        await machine.invalidateGroupSession(roomId);
        const settings=new sdk.EncryptionSettings();
        settings.historyVisibility=sdk.HistoryVisibility.Joined;
        settings.sharingStrategy=sdk.CollectStrategy.onlyTrustedDevices();
        settings.rotationPeriodMessages=BigInt(100);
        const requests=await machine.shareRoomKey(roomId,[new sdk.UserId(recipient.user)],settings);
        return requests.map(r=>({id:r.id,type:r.type,event_type:r.event_type,body:r.body}));
      },{testRoom:targetRoom,recipient:bob});
      const packets=eventContract.validateRoomKeyPackets(requests,bob.user,aIdentity.curve25519,[{deviceId:bob.device,curve25519:bIdentity.curve25519}]);
      assert.equal(packets.flatMap(p=>p.recipients).length,1);
      return {requests,packets};
    }
    async function deliverRotated(batch,targetRoom=testRoom) {
      for(const packet of batch.packets) {
        for(const recipient of packet.recipients) {
          const content=eventContract.olmEventContent(recipient.envelope);
          const processed=await b.evaluate(async ({content,sender})=>{
            const {sdk,machine}=globalThis.fixture;
            const events=await machine.receiveSyncChangesMsc4186(JSON.stringify([{type:"m.room.encrypted",sender,content}]),new sdk.DeviceLists(),new Map());
            if(events.length!==1 || !(events[0] instanceof sdk.DecryptedToDeviceEvent)) throw new Error("Room-key processing failed");
            const raw=JSON.parse(events[0].rawEvent);
            return {type:raw.type,sender:raw.sender,room_id:raw.content.room_id,algorithm:raw.content.algorithm,session_id:raw.content.session_id,senderKey:events[0].encryptionInfo.senderCurve25519Key};
          },{content,sender:alice.user});
          assert.equal(processed.type,"m.room_key");
          assert.equal(processed.sender,alice.user);
          assert.equal(processed.senderKey,aIdentity.curve25519);
          if(targetRoom===testRoom)eventContract.validateTestRoomKey({room_id:processed.room_id,algorithm:processed.algorithm,session_id:processed.session_id},targetRoom);
          else{
            assert.equal(processed.room_id,targetRoom);
            assert.equal(processed.algorithm,"m.megolm.v1.aes-sha2");
            assert.ok(typeof processed.session_id==="string"&&processed.session_id.length>0);
          }
        }
        await a.evaluate(async id=>{const {sdk,machine}=globalThis.fixture;await machine.markRequestAsSent(id,sdk.RequestType.ToDevice,"{}");},packet.requestId);
      }
    }
    async function roomCipher(body,eventId) {
      return a.evaluate(async ({body,eventId,testRoom,sender})=>{
        const {sdk,machine}=globalThis.fixture;
        const content=JSON.parse(await machine.encryptRoomEvent(new sdk.RoomId(testRoom),"m.room.message",JSON.stringify({msgtype:"m.text",body})));
        return {type:"m.room.encrypted",sender,event_id:eventId,origin_server_ts:Date.now(),content};
      },{body,eventId,testRoom,sender:alice.user});
    }
    const firstBatch=await rotateAndShare();
    await deliverRotated(firstBatch);
    const oldEvent=await roomCipher("fixture rotation old","$rotation-old:fixture.invalid");
    assert.equal(await decrypt(b,oldEvent,testRoom),"fixture rotation old");
    const secondBatch=await rotateAndShare();
    await deliverRotated(secondBatch);
    const newEvent=await roomCipher("fixture rotation new","$rotation-new:fixture.invalid");
    messageContract.megolmCiphertextSchema.parse(oldEvent.content);
    messageContract.megolmCiphertextSchema.parse(newEvent.content);
    assert.notEqual(oldEvent.content.session_id,newEvent.content.session_id,"rotation must create a different Megolm session");
    assert.equal(await decrypt(b,newEvent,testRoom),"fixture rotation new");
    await assert.rejects(decrypt(x,newEvent,testRoom),"unrelated device must not decrypt rotated session");
    await assert.rejects(decrypt(b,newEvent,room),"rotated session cannot be used in another room");
    // Synthetic legacy import uses an isolated native destination room.
    // No live migration endpoint, source records or external service.
    const migrationOrigin="https://chatplus-git-staging-soumya100s-projects.vercel.app";
    const generation="a".repeat(64),activationId="b".repeat(32);
    const roomHash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(["chatplus-e2ee-direct-room-v1",migrationOrigin,"alice","bob",generation,activationId])))),n=>n.toString(16).padStart(2,"0")).join("");
    const migrationRoom="!chatplus-direct-"+roomHash+":chatplus.invalid";
    const scope={origin:migrationOrigin,actor:"alice",peer:"bob",generation,activationId,roomId:migrationRoom,migrationId:"c".repeat(32),checkpoint:"d".repeat(64)};
    const source={id:"fixture_old_message",senderId:"alice",receiverId:"bob",text:"  fixture legacy text  ",timestamp:Date.now()-10000};
    const migrationPayload=await legacyMigration.prepareLegacyMigrationPayload(scope,source);
    await deliverRotated(await rotateAndShare(migrationRoom),migrationRoom);
    const migrationEvent=await a.evaluate(async ({roomId,payload,eventType,sender})=>{
      const {sdk,machine}=globalThis.fixture;
      const content=JSON.parse(await machine.encryptRoomEvent(new sdk.RoomId(roomId),eventType,JSON.stringify(payload)));
      return {type:"m.room.encrypted",sender,event_id:"$"+payload.eventId+":fixture.invalid",origin_server_ts:Date.now(),content};
    },{roomId:migrationRoom,payload:migrationPayload,eventType:legacyMigration.LEGACY_MIGRATION_EVENT_TYPE,sender:alice.user});
    messageContract.megolmCiphertextSchema.parse(migrationEvent.content);
    assert.ok(!JSON.stringify(migrationEvent).includes(source.text));
    await assert.rejects(decrypt(x,migrationEvent,migrationRoom),"unrelated device cannot decrypt import");
    await assert.rejects(decrypt(b,migrationEvent,testRoom),"wrong room cannot decrypt import");
    const openedMigration=await b.evaluate(async ({event,roomId})=>{
      const {sdk,machine}=globalThis.fixture;
      const opened=await machine.decryptRoomEvent(JSON.stringify(event),new sdk.RoomId(roomId),new sdk.DecryptionSettings(sdk.TrustRequirement.Untrusted));
      return JSON.parse(opened.event);
    },{event:migrationEvent,roomId:migrationRoom});
    assert.equal(openedMigration.type,legacyMigration.LEGACY_MIGRATION_EVENT_TYPE);
    assert.equal(openedMigration.sender,alice.user);
    const verifiedImport=await legacyMigration.validateLegacyMigrationPayload(scope,openedMigration.content,"alice",migrationPayload.eventId);
    assert.deepEqual(verifiedImport,migrationPayload);
    assert.equal(verifiedImport.body,source.text);
    console.log(name+": native migration-specific Megolm payload roundtrip PASS");
    // Challenge plaintext is created inside Alice's isolated browser.
    // The fixture transfers only the nested Olm ciphertext and commitment.
    const challenge=await a.evaluate(async ({testRoom,alice,bob,sessionId})=>{
      const {sdk,machine}=globalThis.fixture;
      const hex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
      const metadata={challengeId:hex(crypto.getRandomValues(new Uint8Array(16))),roomId:testRoom,sessionId,senderDeviceId:alice.device,recipientDeviceId:bob.device,expiresAt:Date.now()+600000};
      const secret=hex(crypto.getRandomValues(new Uint8Array(32)));
      const value={...metadata,secret};
      const type="io.chatplus.e2ee.session_challenge.v1";
      const content=JSON.parse(await machine.encryptRoomEvent(new sdk.RoomId(testRoom),type,JSON.stringify(value)));
      if(content.session_id!==sessionId)throw new Error("Wrong challenge session");
      const device=await machine.getDevice(new sdk.UserId(bob.user),new sdk.DeviceId(bob.device));
      const envelope=JSON.parse(await device.encryptToDeviceEvent(type,{...metadata,ciphertext:content}));
      const commitment=hex(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(["chatplus-e2ee-session-challenge-v1",location.origin,alice.user,bob.user,metadata.challengeId,metadata.roomId,metadata.sessionId,metadata.senderDeviceId,metadata.recipientDeviceId,metadata.expiresAt,secret])))));
      return {envelope,commitment,metadata};
    },{testRoom,alice,bob,sessionId:newEvent.content.session_id});
    const response=await b.evaluate(async ({challenge,alice,bob})=>{
      const {sdk,machine}=globalThis.fixture;
      const events=await machine.receiveSyncChangesMsc4186(JSON.stringify([{type:"m.room.encrypted",sender:alice.user,content:challenge.envelope}]),new sdk.DeviceLists(),new Map());
      if(events.length!==1||!(events[0] instanceof sdk.DecryptedToDeviceEvent))throw new Error("Olm challenge not decrypted");
      const raw=JSON.parse(events[0].rawEvent);
      if(raw.type!=="io.chatplus.e2ee.session_challenge.v1"||raw.sender!==alice.user||raw.content.recipientDeviceId!==bob.device)throw new Error("Wrong challenge recipient");
      const c=raw.content;
      const opened=await machine.decryptRoomEvent(JSON.stringify({type:"m.room.encrypted",sender:alice.user,event_id:"$challenge-"+c.challengeId+":fixture.invalid",origin_server_ts:Date.now(),content:c.ciphertext}),new sdk.RoomId(c.roomId),new sdk.DecryptionSettings(sdk.TrustRequirement.Untrusted));
      const payload=JSON.parse(opened.event);
      if(payload.type!==raw.type||payload.content.challengeId!==c.challengeId||payload.content.sessionId!==c.sessionId||payload.content.roomId!==c.roomId||payload.content.senderDeviceId!==c.senderDeviceId||payload.content.recipientDeviceId!==c.recipientDeviceId||payload.content.expiresAt!==c.expiresAt)throw new Error("Challenge binding mismatch");
      const device=await machine.getDevice(new sdk.UserId(alice.user),new sdk.DeviceId(alice.device));
      return JSON.parse(await device.encryptToDeviceEvent("io.chatplus.e2ee.session_receipt.v1",payload.content));
    },{challenge,alice,bob});
    const confirmation=await a.evaluate(async ({response,challenge,alice,bob,bobKey})=>{
      const {sdk,machine}=globalThis.fixture;
      const events=await machine.receiveSyncChangesMsc4186(JSON.stringify([{type:"m.room.encrypted",sender:bob.user,content:response}]),new sdk.DeviceLists(),new Map());
      if(events.length!==1||!(events[0] instanceof sdk.DecryptedToDeviceEvent)||events[0].encryptionInfo.senderCurve25519Key!==bobKey)throw new Error("Receipt sender not authenticated");
      const raw=JSON.parse(events[0].rawEvent),value=raw.content;
      if(raw.sender!==bob.user||raw.type!=="io.chatplus.e2ee.session_receipt.v1")throw new Error("Wrong receipt type");
      const hex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
      const digest=hex(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(["chatplus-e2ee-session-challenge-v1",location.origin,alice.user,bob.user,value.challengeId,value.roomId,value.sessionId,value.senderDeviceId,value.recipientDeviceId,value.expiresAt,value.secret])))));
      return digest===challenge.commitment;
    },{response,challenge,alice,bob,bobKey:bIdentity.curve25519});
    assert.equal(confirmation,true,"recipient must recover current session challenge through native Megolm and authenticated Olm");
    console.log(name+": strict native test-room fanout, rotation and encrypted session challenge PASS");
    await b.evaluate(() => globalThis.fixture.machine.close());
    assert.equal(await boot(b, bob), bKey, "device identity survives reload");
    assert.equal(await decrypt(b, e1), first, "room keys survive reload");
    console.log(name + ": independent devices, signed enrollment proof, key comparison, Olm key delivery, Megolm ciphertext, wrong-room/outsider/tamper rejection, out-of-order messages, IndexedDB restart PASS");
  } finally {
    await browser.close();
  }
}
try {
  const profiles = [
    ["Chromium", chromium, {}], ["Firefox", firefox, {}], ["WebKit", webkit, {}],
    ["Android Chrome emulation", chromium, devices["Pixel 5"]],
  ];
  for (const [name, engine, options] of profiles) await scenario(name, engine, options);
} finally {
  await new Promise(resolve => server.close(resolve));
  await rm(policyDir, { recursive: true, force: true });
}
