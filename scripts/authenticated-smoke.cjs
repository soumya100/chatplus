const { auditScreens } = require("./authenticated-accessibility.cjs");
const { runSoak } = require("./chat-soak.cjs");
const { verifyCommunityJourney } = require("./community-journey.cjs");
const { verifyAttachmentDownload } = require("./verify-attachment-download.cjs");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes, createDecipheriv, createHash } = require("node:crypto");
const { request, chromium, firefox, webkit } = require("playwright");
const bcrypt = require("bcryptjs");
const { Redis } = require("@upstash/redis");

const origin = "http://127.0.0.1:3101";
const redisUrl = "http://127.0.0.1:8079";
const prefix = "ci-smoke:";

async function openActorPage(browser, account) {
    const context = await browser.newContext({
      baseURL: origin,
      storageState: await account.client.storageState(),
      serviceWorkers: "block",
    });
    // Only the local Next.js server should receive browser traffic in CI.
    await context.route(url => url.origin !== origin, route => route.abort());
    await context.routeWebSocket("**/*", socket => socket.close());
    return context.newPage();

}

async function verifyOfflineOwnership(sender, other, groupChat) {
  const browser = await chromium.launch();
  try {
    const page = await openActorPage(browser, sender);
    const context = page.context();
    const path = "/dashboard/chats/" + encodeURIComponent(groupChat);
    const marker = "Offline " + randomUUID();
    const sent = [];
    let blocked = true;
    await page.route("**/api/message/send", async route => {
      sent.push(route.request().postDataJSON());
      if (blocked) await route.abort("failed");
      else await route.continue();
    });
    const editor = page.locator('textarea[aria-label^="Message "]');
    await page.goto(path, {waitUntil:"networkidle"});
    await editor.fill(marker);
    await editor.press("Enter");
    await page.waitForFunction(() => {
      const area = document.querySelector('textarea[aria-label^="Message "]');
      return area && !area.disabled && !area.value;
    });
    assert.equal(sent.length, 1);
    async function switchTo(account) {
      await page.goto("about:blank");
      await context.clearCookies();
      await context.addCookies((await account.client.storageState()).cookies);
      await page.goto(path, {waitUntil:"networkidle"});
      await editor.waitFor();
      const session = await context.request.get("/api/auth/session");
      assert.equal((await session.json()).user.id, account.id);
    }
    blocked = false;
    await switchTo(other);
    assert.equal(sent.length, 1, "another user must not replay this draft");
    assert.equal(await page.getByText(marker,{exact:true}).count(), 0, "another user must not see this draft");
    const [response] = await Promise.all([
      page.waitForResponse(res => new URL(res.url()).pathname === "/api/message/send"),
      switchTo(sender),
    ]);
    assert.equal(response.status(), 200);
    assert.equal((await response.json()).senderId, sender.id);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0], sent[1]);
    console.log("Offline draft isolation and original-sender replay passed.");
  } finally {
    await browser.close();
  }
}

async function verifyMobileHistory(page, path, db, chatId, sender, recipient) {
  // Add older rows only to disposable CI Redis. Never send fixture messages.
  const key = prefix + "chat:" + chatId + ":messages";
  const start = Date.now() - 3600000;
  const rows = Array.from({length: 40}, (_, i) => ({
    score: start + i,
    member: JSON.stringify({id: randomUUID(), timestamp: start + i, senderId: sender.id,
      receiverId: recipient.id, text: "Mobile history sample " + i})
  }));
  try {
    await db.zadd(key, ...rows);
    await page.setViewportSize({width: 360, height: 640});
    await page.goto(path, {waitUntil: "networkidle"});
    const history = page.getByRole("log", {name: "Chat message history"});
    const editor = page.locator("#chat-message-input");
    await editor.waitFor();
    const menu = page.getByRole("button", {name: "Menu", exact: true});
    const status = page.locator('[aria-label="Conversation encryption status"]');
    assert.ok((await menu.boundingBox()).y + (await menu.boundingBox()).height <= (await status.boundingBox()).y);
    assert.ok(await history.evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight > 80));
    await history.evaluate(el => { el.scrollTop = -el.scrollHeight; });
    const more = page.getByRole("button", {name: "Load earlier messages"});
    await more.click();
    await page.getByText("Mobile history sample 0", {exact: true}).waitFor({state: "attached"});
    await page.setViewportSize({width: 360, height: 420});
    await editor.focus();
    await page.waitForFunction(() => {
      const box = document.getElementById("chat-message-input").getBoundingClientRect();
      return box.top > 0 && box.bottom <= 421;
    }, undefined, {timeout: 5000});
    assert.ok(await history.evaluate(el => Math.abs(el.scrollTop) > 80), "pagination must preserve reading position");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  } finally {
    await db.zrem(key, ...rows.map(row => row.member));
  }
}

async function verifyComposer(engine, sender, recipient, chatId, kind, db) {
  const browser = await engine.launch({ headless: true });
  let stage = "open";
  try {
    const page = await openActorPage(browser, sender);
    const path = "/dashboard/chats/" + encodeURIComponent(chatId);
    const errors = [];
    const recordError = side => error => {
      // Report only the error category and bundle position, never request data.
      const code = error.message.match(/Minified React error #\d+/)?.[0];
      const frame = error.stack?.match(/_next\/static\/chunks\/[\w.-]+\.js:\d+:\d+/)?.[0];
      const category = code || (/cancel|abort|load failed/i.test(error.message) ? "interrupted" : error.name);
      console.error("Composer page error", side, stage, category, frame || "no bundle frame");
      errors.push(category);
    };
    page.on("pageerror", recordError("sender"));
    const attempts = [];
    await page.route("**/api/message/send", async route => {
      attempts.push(route.request().postDataJSON());
      if (attempts.length === 1) {
        await route.fulfill({ status: 503, contentType: "text/plain", body: "Temporary delivery failure" });
      } else {
        await route.continue();
      }
    });
    await page.goto(path, { waitUntil: "networkidle" });
    const editor = page.locator('textarea[aria-label^="Message "]');
    const marker = "Delivery  " + randomUUID();
    stage = "draft";
    await editor.fill(marker);
    const send = page.getByRole("button", {name: "Send message", exact: true});
    const response = () => page.waitForResponse(res => new URL(res.url()).pathname === "/api/message/send");
    const [failed] = await Promise.all([response(), send.click()]);
    assert.equal(failed.status(), 503);
    stage = "resubmit";
    await page.locator('textarea[aria-label^="Message "]:enabled').waitFor();
    assert.equal(await editor.inputValue(), marker);
    const [accepted] = await Promise.all([response(), editor.press("Enter")]);
    assert.equal(accepted.status(), 200);
    const saved = await accepted.json();
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].expectedSenderId, sender.id);
    assert.ok(attempts[0].requestId);
    assert.deepEqual(attempts[0], attempts[1]);
    assert.equal(saved.senderId, sender.id);
    stage = "single sender copy";
    const row = '[id="message-' + saved.id + '"]';
    await page.locator(row).first().waitFor();
    assert.equal(await page.locator(row).count(), 1);
    assert.equal(await editor.inputValue(), "");
    stage = "recipient load";
    const reader = await openActorPage(browser, recipient);
    reader.on("pageerror", recordError("recipient"));
    await reader.goto(path, {waitUntil:"networkidle"});
    await reader.locator(row).locator("[data-message-body]").waitFor();
    assert.equal(await reader.locator(row).locator("[data-message-body]").textContent(), marker);
    stage = "recipient reload";
    await reader.reload({waitUntil:"networkidle"});
    await reader.locator(row).locator("[data-message-body]").waitFor();
    assert.equal(await reader.locator(row).locator("[data-message-body]").textContent(), marker);
    stage = "durable history";
    const history = await recipient.client.get("/api/message/history?chatId="+encodeURIComponent(chatId)+"&limit=30");
    assert.equal(history.status(), 200);
    assert.equal((await history.json()).messages.filter(item => item.text === marker).length, 1);
    if (kind === "direct") {
      stage = "mobile history and keyboard resize";
      await verifyMobileHistory(reader, path, db, chatId, sender, recipient);
    }
    stage = "uncaught page errors";
    assert.deepEqual(errors, []);
    console.log("Composer retry passed", engine.name(), kind);
  } catch (error) {
    console.error("Composer failure", engine.name(), kind, stage, error.name);
    throw error;
  } finally {
    await browser.close();
  }
}

async function checkAccessibility(owner, moderator, communityId) {
  const browser = await chromium.launch({ headless: true });
  try {
    const pages = await Promise.all([owner, moderator].map(actor => openActorPage(browser, actor)));
    const errors = [];
    for (const page of pages) page.on("pageerror", error => errors.push(error.name));
    await auditScreens(origin, communityId, ...pages);
    assert.deepEqual(errors, [], "uncaught accessibility journey errors");
  } finally {
    await Promise.all(browser.contexts().map(context => context.close()));
    await browser.close();
  }
}

async function runCommunityJourney(owner, member, outsider, community, groupIds) {
  const browser = await chromium.launch({ headless: true });
  try {
    const actors = await Promise.all([owner, member, outsider].map(async account => ({
      page: await openActorPage(browser, account),
    })));
    const errors = [];
    for (const actor of actors) actor.page.on("pageerror", error => errors.push(error.name));
    await verifyCommunityJourney({
      base: origin, admin: actors[0], member: actors[1], outsider: actors[2],
      community, groupIds, marker: "CI " + randomUUID().slice(0, 8),
    });
    assert.deepEqual(errors, [], "uncaught community browser errors");
  } catch (error) {
    console.error("Community browser check:", error.message.split("\n")[0],
      error.stack?.split("\n").find(line => line.includes("community-journey.cjs")));
    throw error;
  } finally {
    await Promise.all(browser.contexts().map(context => context.close()));
    await browser.close();
  }
}

async function verifyChatDownload(account, chat, messageId, downloadPath, expectedBytes) {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await openActorPage(browser, account);
    const errors = [];
    page.on("pageerror", error => errors.push(error.name));
    const response = await page.goto("/dashboard/chats/" + encodeURIComponent(chat), { waitUntil: "domcontentloaded" });
    assert.equal(response?.status(), 200, "authenticated chat navigation");
    assert.equal(page.url(), origin + "/dashboard/chats/" + encodeURIComponent(chat));
    await verifyAttachmentDownload(page, messageId, "fixture.txt", downloadPath, expectedBytes);
    assert.deepEqual(errors, [], "uncaught errors on the group chat page");
    console.log("Browser attachment passed: signed-in group chat, filename and exact downloaded bytes.");
  } finally {
    await Promise.all(browser.contexts().map(context => context.close()));
    await browser.close();
  }
}

// Only called after the CI-only loopback checks in main. Copy the full RDB
// between disposable containers without exporting it as a workflow artifact.
async function verifySnapshot(chat, direct, ownerId) {
  const { execFileSync } = require("node:child_process");
  const docker = (...args) => execFileSync("docker", args, { timeout: 20000 });
  const redis = (container, ...args) => docker("exec", container, "redis-cli", "-e", "--raw", ...args);
  const source = "smoke-redis";
  const target = "ci-recovery-" + randomUUID();
  const ttlKey = prefix + "recovery:" + randomUUID();
  const queries = [
    ["ZRANGE", prefix+"chat:"+chat+":messages", "0", "-1", "WITHSCORES"],
    ["ZRANGE", prefix+"chat:"+direct+":messages", "0", "-1", "WITHSCORES"],
    ["ZRANGE", prefix+"chat:"+direct+":delivery:outbox", "0", "-1", "WITHSCORES"],
    ["HGET", prefix+"user:"+ownerId+":unread", direct],
    ["GET", ttlKey],
  ];
  const read = name => queries.map(query => redis(name, ...query));
  const expiry = name => Number(redis(name,"PEXPIRETIME",ttlKey).toString().trim());
  redis(source,"SET",ttlKey,"temporary","EX","300");
  const expected = read(source);
  assert.ok(expected.every(result => result.length > 1), "Snapshot fixtures must be populated");
  const deadline = expiry(source);
  assert.ok(deadline > Date.now());
  assert.equal(redis(source,"SAVE").toString().trim(),"OK");
  docker("create","--name",target,"--network","none","redis:7.4-alpine");
  try {
    const archive = docker("cp",source+":/data/dump.rdb","-");
    execFileSync("docker",["cp","-",target+":/data/"],{input:archive,timeout:20000});
    docker("start",target);
    let ready = false;
    for (let i=0;i<40;i++) {
      try {
        if (redis(target,"PING").toString().trim()==="PONG") { ready=true; break; }
      } catch { /* Redis may still be loading the snapshot. */ }
      await new Promise(resolve => setTimeout(resolve,250));
    }
    assert.ok(ready,"Isolated restore did not start");
    assert.ok(read(target).every((bytes,i) => bytes.equals(expected[i])), "Restored chat data must match");
    assert.equal(expiry(target),deadline);
    console.log("Full disposable Redis snapshot restored with matching group and direct histories, outbox, unread count and expiration.");
  } finally {
    docker("rm","-fv",target);
    redis(source,"DEL",ttlKey);
  }
}

async function main() {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.NEXTAUTH_URL, origin);
  assert.equal(process.env.UPSTASH_REDIS_REST_URL, redisUrl);
  assert.equal(process.env.REDIS_KEY_PREFIX, prefix);
  const db = new Redis({ url: redisUrl, token: process.env.UPSTASH_REDIS_REST_TOKEN });
  const { fixture, configuration } = require("./staging-fixtures.cjs");
  assert.throws(() => configuration({ ...process.env, GITHUB_REF: "refs/heads/main" }));
  const suffix = randomUUID().replaceAll("-", "");
  const qa = await fixture(db, prefix, "admin", suffix);
  const refreshed = await fixture(db, prefix, "admin", suffix);
  assert.equal(refreshed.id, qa.id);
  assert.ok(refreshed.password !== qa.password);
  const saved = await db.get(prefix + "user:" + qa.id);
  assert.ok(await bcrypt.compare(refreshed.password, saved.password));
  assert.equal(saved.auth.sessionVersion, 1);
  const unrelated = qa.email.replace("qa-admin-", "qa-member-");
  await db.set(prefix + "user:email:" + unrelated, qa.id);
  await assert.rejects(fixture(db, prefix, "member", suffix), /Refusing to change/);
  assert.ok((await db.get(prefix + "user:" + qa.id)).password === saved.password);
  await db.set(prefix + "user:" + qa.id, { ...saved, suspendedAt: Date.now() });
  await assert.rejects(fixture(db, prefix, "admin", suffix), /Refusing to change/);
  await db.srem(prefix + "users", qa.id);
  await db.del(prefix + "user:" + qa.id, prefix + "user:email:" + qa.email,
    prefix + "user:email:" + unrelated, prefix + "qa:v1:" + qa.email);
  console.log("Fixture ownership and credential rotation checks passed.");
  const contexts = [];
  async function check(response, expected, label) {
    const result = await response;
    assert.equal(result.status(), expected, label);
    return result;
  }
  async function csrf(client) {
    const response = await check(client.get("/api/auth/csrf"), 200, "CSRF");
    const { csrfToken } = await response.json();
    assert.ok(csrfToken);
    return csrfToken;
  }
  async function login(role) {
    const id = randomUUID();
    const moderator = role === "moderator";
    const email = moderator ? "ci-moderator@example.invalid" : id + "@example.invalid";
    const password = randomBytes(24).toString("hex");
    await db.set(prefix + "user:" + id, { id, email, name: role, password: await bcrypt.hash(password, 12) });
    await db.set(prefix + "user:email:" + email, id);
    await db.sadd(prefix + "users", id);
    return authenticate();

    async function authenticate() {
      const client = await request.newContext({ baseURL: origin, maxRedirects: 0 });
      contexts.push(client);
      await check(client.post("/api/auth/callback/credentials", {
        form: { csrfToken: await csrf(client), callbackUrl: origin + "/dashboard", json: "true", email, password },
      }), 200, role + " credentials");
      const session = await (await check(client.get("/api/auth/session"), 200, role + " session")).json();
      assert.ok(session.user?.id === id && !session.user.mfaPending && session.user.isSuperAdmin === moderator, role + " session identity");
      return { id, client, authenticate, label: role };
    }
  }

  try {
    assert.equal(await db.ping(), "PONG");
    const member = await login("member");
    const outsider = await login("outsider");
    const owner = await login("owner");
    const moderator = await login("moderator");
    const post = async (account, path, data, status) =>
      (await check(account.client.post(path, { data }), status, "POST " + path)).json();
    assert.ok(!process.env.PUSHER_APP_SECRET, "realtime delivery must be disabled in this smoke server");
    const { group } = await post(owner, "/api/group/create", {
      name: "CI group", memberIds: [member.id],
    }, 201);
    const gid = group.id;
    assert.deepEqual([...group.memberIds].sort(), [owner.id, member.id].sort());
    const chat = "group--" + gid;

    // Send through the real route, including an identical retry and a conflicting retry.
    async function sendWithRetry(chatId) {
      const path = "/api/message/send";
      const data = { chatId, text: "CI history fixture", requestId: randomUUID() };
      const saved = await post(member, path, data, 200);
      assert.ok(saved.id);
      assert.equal((await post(member, path, data, 200)).id, saved.id);
      await check(member.client.post(path, { data: { ...data, text: "Changed" } }), 409, "conflicting send retry");
      const key = prefix + "chat:" + chatId;
      assert.equal(await db.zcard(key + ":messages"), 1, "single persisted message");
      assert.equal(await db.zcard(key + ":delivery:outbox"), 1, "single delivery awaiting retry");
      assert.equal(Number(await db.hget(prefix + "user:" + owner.id + ":unread", chatId)), 1);
      return saved;
    }
    const message = await sendWithRetry(chat);
    const roster = "/api/group/" + gid + "/members";
    const history = "/api/message/history?chatId=" + chat + "&limit=10";
    const get = async (account, path) => (await check(account.client.get(path), 200, path)).json();
    assert.deepEqual((await get(member, "/api/group/list")).map(g => g.id), [gid]);
    assert.deepEqual(await get(outsider, "/api/group/list"), []);
    const { members } = await get(member, roster);
    assert.deepEqual(members.map(user => user.id).sort(), [...group.memberIds].sort());
    assert.ok(members.every(user => !("password" in user) && !("email" in user)));
    const { messages } = await get(member, history);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].id, message.id);
    for (const path of [roster, history]) await check(outsider.client.get(path), 403, "outsider " + path);
    await db.sadd(prefix + "user:" + owner.id + ":friends", member.id);
    await db.sadd(prefix + "user:" + member.id + ":friends", owner.id);
    const direct = [owner.id, member.id].sort().join("--");
    const directMessage = await sendWithRetry(direct);
    const directHistory = "/api/message/history?chatId=" + direct + "&limit=10";
    assert.equal((await get(owner, directHistory)).messages[0].id, directMessage.id);
    for (const account of [outsider, moderator]) {
      await check(account.client.get(directHistory), 403, "private direct history");
    }
    await verifySnapshot(chat, direct, owner.id);
    // Exercise the production build through HTTP with independent cookie jars.
    // Reuse three identities so no load reaches a hosted provider.
    const actors = [member, owner, member, outsider];
    const clients = await Promise.all(Array.from({length:32}, async (_,i) => {
      const actor = actors[i % actors.length];
      const client = await request.newContext({ baseURL:origin, maxRedirects:0, storageState:await actor.client.storageState() });
      contexts.push(client);
      return {client, denied:actor===outsider};
    }));
    const latency = [];
    for (let round=0;round<10;round++) {
      await Promise.all(clients.map(async ({client,denied},i) => {
        const groupRead = (i+round)%2===0;
        const start = performance.now();
        const response = await check(client.get(groupRead ? history : directHistory, {timeout:15000}),denied ? 403 : 200,"concurrent history");
        if (!denied) {
          const body = await response.json();
          assert.equal(body.messages.length,1);
          assert.equal(body.messages[0].id,groupRead ? message.id : directMessage.id);
        }
        latency.push(Math.ceil(performance.now()-start));
      }));
    }
    latency.sort((a,b)=>a-b);
    const percentile = p => latency[Math.ceil(latency.length*p)-1];
    console.log("Concurrent history checks",JSON.stringify({clients:clients.length,requests:latency.length,expectedDenials:80,p50Ms:percentile(.5),p95Ms:percentile(.95),maxMs:percentile(1)}));
    console.log("Delivery fallback passed: group creation, group and direct sends, retries, unread counts and outboxes.");
    const create = { name: "CI community", groupIds: [gid] };
    await post(member, "/api/community", create, 403);
    const { community } = await post(owner, "/api/community", create, 201);
    assert.deepEqual((await get(member, "/api/community")).communities.map(c => c.id), [community.id]);
    assert.deepEqual((await get(outsider, "/api/community")).communities, []);

    const overview = "/api/superadmin/overview";
    const moderate = (actor, action, userId, status) => check(
      actor.client.patch(overview, { data: { action, userId } }), status, actor.id + " moderation " + action
    );
    for (const actor of [owner, member, outsider]) {
      await check(actor.client.get(overview), 404, "private moderation dashboard");
      await moderate(actor, "suspend", outsider.id, 404);
    }
    const dashboard = await get(moderator, overview);
    assert.deepEqual(dashboard.users.filter(u => u.isSuperAdmin).map(u => u.id), [moderator.id]);
    assert.ok(dashboard.users.every(u => !("password" in u) && !("auth" in u)));
    assert.ok(dashboard.groups.some(g => g.id === gid));
    assert.ok(dashboard.communities.some(c => c.id === community.id));
    await moderate(moderator, "suspend", moderator.id, 400);
    assert.equal((await get(moderator, roster)).members.length, 2);
    assert.equal((await get(moderator, history)).messages[0].id, message.id);

    const feed = "/api/community/" + community.id + "/announcements";
    const inbox = "/api/community/notifications";
    const data = { text: "CI announcement", requestId: "v1-" + Date.now() + "-" + randomUUID() };
    await post(member, feed, data, 403);
    const first = await post(owner, feed, data, 201);
    assert.equal(first.deliveredGroups, 1);
    assert.ok(first.announcement.id);
    const retry = await post(owner, feed, data, 200);
    assert.equal(retry.announcement.id, first.announcement.id);
    await post(owner, feed, { ...data, text: "Changed" }, 409);
    assert.deepEqual((await get(member, feed)).announcements.map(a => a.id), [first.announcement.id]);
    await check(outsider.client.get(feed), 403, "private announcement feed");
    const delivered = (await get(member, history)).messages.filter(m => m.text === data.text);
    assert.equal(delivered.length, 1, "single broadcast in group history");

    // The server runs without Pusher. Polling must retain the receipt until acknowledged.
    for (const account of [owner, outsider]) assert.deepEqual((await get(account, inbox)).notifications, []);
    const pending = await get(member, inbox);
    assert.equal(pending.notifications.length, 1);
    assert.equal(Number(pending.unreadCounts[chat]), 1);
    const { message: notice, receipt } = pending.notifications[0];
    assert.equal(notice.id, delivered[0].id);
    assert.equal(notice.receiverId, chat);
    assert.equal(notice.text, data.text);
    assert.ok(receipt);
    const ack = { receipts: [receipt] };
    await post(outsider, inbox, ack, 200);
    assert.deepEqual((await get(member, inbox)).notifications, pending.notifications);
    await post(member, inbox, ack, 200);
    assert.deepEqual((await get(member, inbox)).notifications, []);
    console.log("Community smoke passed: broadcast retries, group history, durable notifications and scoped acknowledgement.");

    // Missing Pusher credentials must not turn a committed creation into HTTP 500.
    const groupsPath = "/api/community/" + community.id + "/groups";
    const details = { name: "Second CI group", memberIds: [member.id] };
    await post(member, groupsPath, details, 403);
    const { group: linked } = await post(owner, groupsPath, details, 201);
    assert.deepEqual((await get(member, "/api/group/list")).map(g => g.id).sort(), [gid, linked.id].sort());
    assert.deepEqual((await get(owner, "/api/community")).communities[0].groupIds.sort(), [gid, linked.id].sort());
    await check(outsider.client.get("/api/group/" + linked.id + "/members"), 403, "linked group isolation");
    const linkedChat = "group--" + linked.id;

    await runCommunityJourney(owner, member, outsider, community, [gid, linked.id]);
    await runSoak({ admin: owner, member, outsider }, gid, 30, async (actor, route) => {
      const response = await actor.client.get(route, { timeout: 15000 });
      const status = response.status();
      await response.dispose();
      return status;
    });

    await checkAccessibility(owner, moderator, community.id);
    await check(owner.client.post("/api/message/send", {data: {
      text: "Wrong session", chatId: chat, requestId: randomUUID(), expectedSenderId: member.id,
    }}), 412, "stale browser account");
    await verifyOfflineOwnership(owner, member, chat);
    for (const engine of [chromium, firefox, webkit]) {
      await verifyComposer(engine, member, owner, direct, "direct", db);
      await verifyComposer(engine, owner, member, chat, "group");
    }

    // Route the real Blob SDK's PUT to a loopback-only receiver. The existing
    // download fixture serves the exact bytes captured here.
    assert.equal(process.env.VERCEL_BLOB_API_URL, "http://127.0.0.1:8089");
    const bytes = Buffer.from("Community smoke test");
    const file = require("node:path").join(process.env.RUNNER_TEMP, "community-smoke.bin");
    const { writeFile, rm } = require("node:fs/promises");
    const blobUrl = "https://ci-smoke.public.blob.vercel-storage.com/community-encrypted/fixture.bin";
    const uploads = [];
    let wroteFixture = false;
    const server = require("node:http").createServer(async (req, res) => {
      try {
        const pathname = new URL(req.url, process.env.VERCEL_BLOB_API_URL).searchParams.get("pathname");
        if (req.method !== "PUT" || !/^community-encrypted\/[\w-]{24}\.bin$/.test(pathname)) {
          res.writeHead(400).end();
          return;
        }
        const chunks = [];
        let length = 0;
        for await (const chunk of req) {
          length += chunk.length;
          if (length > bytes.length + 28) return res.writeHead(413).end();
          chunks.push(chunk);
        }
        uploads.push({ pathname, body: Buffer.concat(chunks) });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ url: blobUrl, downloadUrl: blobUrl, pathname, contentType: "application/octet-stream", contentDisposition: "attachment" }));
      } catch {
        res.destroy();
      }
    });
    server.listen(8089, "127.0.0.1");
    await require("node:events").once(server, "listening");
    try {
      const requestId = "v1-" + Date.now() + "-" + randomUUID();
      const upload = (account, status, buffer = bytes) => check(account.client.post(feed, {
        multipart: { text: "File broadcast", requestId, file: { name: "fixture.txt", mimeType: "text/plain", buffer } },
      }), status, "multipart upload expected " + status);
      await upload(member, 403);
      await upload(owner, 400, Buffer.from([0]));
      assert.equal(uploads.length, 0);
      const { announcement, deliveredGroups } = await (await upload(owner, 201)).json();
      assert.equal(deliveredGroups, 2);
      const attachmentId = announcement.attachment.id;
      assert.ok(!("blobUrl" in announcement.attachment));
      assert.equal((await (await upload(owner, 200)).json()).announcement.id, announcement.id);
      await upload(owner, 409, Buffer.from("Changed"));
      assert.equal(uploads.length, 1, "one storage write across retries");
      assert.equal(uploads[0].pathname, "community-encrypted/" + attachmentId + ".bin");
      const encrypted = uploads[0].body;
      assert.equal(encrypted.length, bytes.length + 28);
      const decipher = createDecipheriv("aes-256-gcm", Buffer.from(process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY, "hex"), encrypted.subarray(0, 12));
      decipher.setAAD(Buffer.from(JSON.stringify([community.id, attachmentId])));
      decipher.setAuthTag(encrypted.subarray(12, 28));
      assert.deepEqual(Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]), bytes);
      const download = feed + "?attachment=" + attachmentId;
      const key = prefix + "community:" + community.id + ":attachment:" + attachmentId;
      const record = await db.get(key);
      assert.equal(record.blobUrl, blobUrl);
      assert.equal(record.digest, createHash("sha256").update(bytes).digest("hex"));
      assert.equal(await db.zscore(prefix + "media:orphans", blobUrl), null);
      assert.equal(Number(await db.zscore(prefix + "community:attachment-expiry", blobUrl)), record.expiresAt);
      await writeFile(file, encrypted, { flag: "wx", mode: 0o600 });
      wroteFixture = true;
      console.log("Upload smoke passed: multipart validation, retry deduplication, ciphertext and retention tracking.");
      await check(outsider.client.get(download), 403, "outsider attachment");
      const response = await check(member.client.get(download), 200, "member attachment");
      assert.deepEqual(await response.body(), bytes);
      assert.match(response.headers()["cache-control"], /no-store/);
      assert.equal(response.headers()["x-content-type-options"], "nosniff");
      for (const [actor, target] of [[owner, chat], [member, linkedChat]]) {
        const page = await get(actor, "/api/message/history?chatId=" + encodeURIComponent(target) + "&limit=10");
        const copies = page.messages.filter(m => m.communityAnnouncementId === announcement.id);
        assert.equal(copies.length, 1, "single attachment per group");
        assert.equal(copies[0].mediaUrl, download);
        await verifyChatDownload(actor, target, copies[0].id, download, bytes);
      }
      console.log("Linked groups passed: creation without Pusher and two authenticated browser downloads.");
      const damaged = Buffer.from(encrypted);
      damaged[12] ^= 1;
      await writeFile(file, damaged);
      await check(member.client.get(download), 503, "damaged authentication tag");
      await writeFile(file, encrypted);
      await db.set(key, { ...record, expiresAt: Date.now() - 1000 });
      await check(member.client.get(download), 404, "expired attachment");
      await db.set(key, record);
      await check(member.client.get(download), 200, "restored attachment");

      // The browser may have acknowledged the original notifications.
      const remaining = (await get(member, inbox)).notifications;
      if (remaining.length) await post(member, inbox, { receipts: remaining.map(n => n.receipt) }, 200);
      await post(owner, feed, { text: "Queued before policy change" }, 201);
      assert.equal((await get(member, inbox)).notifications.length, 2);
      // Seed the durable encryption requirement only in disposable Redis.
      for (const target of [chat, linkedChat]) {
        const scope = JSON.stringify(["unsupported", target]);
        await db.set(prefix + "e2ee:conversation-policy:" + createHash("sha256").update(scope).digest("hex"), "reserved");
      }
      for (const path of [history, feed, download]) {
        await check(member.client.get(path), 409, "plaintext blocked " + path);
      }
      assert.deepEqual((await get(member, inbox)).notifications, []);
      await post(owner, feed, { text: "Blocked broadcast" }, 409);
      const [restricted] = (await get(member, "/api/community")).communities;
      assert.equal(restricted.legacyBlocked, true);
      assert.deepEqual(restricted.announcements, []);
      console.log("Attachment smoke passed: member download, outsider denial, tamper detection, expiry and plaintext restrictions.");
    } finally {
      server.close();
      if (wroteFixture) await rm(file, { force: true });
    }

    await check(member.client.post("/api/auth/signout", {
      form: { csrfToken: await csrf(member.client), json: "true", callbackUrl: origin + "/login" },
    }), 200, "logout");
    await check(member.client.get(history), 401, "history after logout");
    await check(member.client.get(inbox), 401, "notifications after logout");
    assert.ok((await get(outsider, "/api/auth/session")).user?.id === outsider.id);
    // Leave one cookie jar untouched until after restoration.
    const second = await outsider.authenticate();
    await moderate(moderator, "suspend", outsider.id, 200);
    await check(second.client.get("/api/group/list"), 401, "suspended session");
    await moderate(moderator, "restore", outsider.id, 200);
    await check(outsider.client.get("/api/group/list"), 401, "old session after restoration");
    const restored = await outsider.authenticate();
    assert.deepEqual(await get(restored, "/api/group/list"), []);
    await moderate(moderator, "restore", outsider.id, 200);
    assert.deepEqual(await get(restored, "/api/group/list"), []);
    console.log("Moderation smoke passed: four roles, suspension, session revocation and fresh login.");
    console.log("Authenticated smoke passed: separate sessions, group roster, message history, outsider denial and logout.");
  } finally {
    await Promise.all(contexts.map(client => client.dispose()));
  }
}

main().catch(error => {
  console.error("Authenticated smoke failed:", error.name, error.code === "ERR_ASSERTION" ? error.message.split("\n")[0] : error.stack?.split("\n").find(line => /scripts\/(?:authenticated-smoke|authenticated-accessibility)\.cjs:\d+/.test(line)));
  process.exitCode = 1;
});
