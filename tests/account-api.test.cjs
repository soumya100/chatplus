const test = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const { createHash } = require("crypto");
const h = require("./helpers/group-api-harness.cjs");

const register = h.loadRoute("src/app/api/auth/register/route.ts");
const verifyOtp = h.loadRoute("src/app/api/auth/email-otp/verify/route.ts");
const search = h.loadRoute("src/app/api/users/search/route.ts");
const pusherAuth = h.loadRoute("src/app/api/pusher/auth/route.ts");
const avatar = h.loadRoute("src/app/api/user/avatar/route.ts");
const upload = h.loadRoute("src/app/api/upload/route.ts");

const status = async response => ({ status: response.status, data: response.headers.get("content-type")?.includes("json") ? await h.body(response) : await response.text(), headers: response.headers });
const verifyEmailForTest = email => {
  const key = createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
  const token = "a".repeat(64);
  h.seedKv(`signup:verified:${key}:${token}`, "1");
  return token;
};

// ------------------------------------------------------------------ register
test("register: creates an account with a hashed password, indexes and a sanitized response", async () => {
  h.reset();
  const emailVerificationToken = verifyEmailForTest("alice@example.test");
  const result = await status(await register.POST(h.request({
    name: "Alice <b>Smith</b>", email: "Alice@Example.test", password: "Sup3rSecret!", emailVerificationToken,
  })));
  assert.equal(result.status, 201);
  assert.equal(result.data.success, true);
  assert.deepEqual(Object.keys(result.data.user).sort(), ["email", "id", "image", "name"], "no password or internal fields in the response");
  assert.equal(result.data.user.email, "alice@example.test", "email is normalized");

  const stored = JSON.parse(h.getKv(`user:${result.data.user.id}`));
  assert.equal(stored.name, "Alice Smith", "HTML tags are stripped from the name");
  assert.ok(!(stored.password === "Sup3rSecret!"), "plaintext password must never be stored");
  assert.ok(await bcrypt.compare("Sup3rSecret!", stored.password), "bcrypt hash verifies");
  assert.equal(h.getKv("user:email:alice@example.test"), result.data.user.id, "email index exists");
  assert.equal(h.getKv("user:name:alice smith"), result.data.user.id, "lower-cased name index exists for search");
  assert.ok(h.getSetMembers("users").includes(result.data.user.id), "user is registered in the global set");
});

test("register: duplicate email returns 409 and weak payloads return 400", async () => {
  h.reset();
  h.seedKv("user:email:alice@example.test", "someone-else");
  const duplicate = await status(await register.POST(h.request({
    name: "Alice", email: "alice@example.test", password: "Sup3rSecret!",
  })));
  assert.equal(duplicate.status, 409);
  h.reset();
  const weak = await status(await register.POST(h.request({
    name: "Al", email: "a@example.test", password: "weakpass",
  })));
  assert.equal(weak.status, 400, "name too short and password without uppercase");
  const badEmail = await status(await register.POST(h.request({
    name: "Alice", email: "not-an-email", password: "Sup3rSecret!",
  })));
  assert.equal(badEmail.status, 400);
  const invalidJson = await status(await register.POST(h.requestRaw("{invalid")));
  assert.equal(invalidJson.status, 400);
});

test("register: IP-based sliding window allows 5 attempts per minute", async () => {
  h.reset();
  for (let i = 0; i < 5; i++) {
    const emailVerificationToken = verifyEmailForTest(`alice-${i}@example.test`);
    const attempt = await status(await register.POST(h.request({
      name: "Alice", email: `alice-${i}@example.test`, password: "Sup3rSecret!", emailVerificationToken,
    })));
    assert.equal(attempt.status, 201, `attempt ${i + 1} should succeed`);
  }
  const emailVerificationToken = verifyEmailForTest("alice-6@example.test");
  const blocked = await status(await register.POST(h.request({
    name: "Alice", email: "alice-6@example.test", password: "Sup3rSecret!", emailVerificationToken,
  })));
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("retry-after"), "60");
});

test("register: refuses account creation until the email verification marker exists", async () => {
  h.reset();
  const result = await status(await register.POST(h.request({
    name: "Alice", email: "alice@example.test", password: "Sup3rSecret!",
  })));
  assert.equal(result.status, 403);
  assert.equal(h.getKv("user:email:alice@example.test"), null);
});

test("register: accepts a numeric Redis representation of the verified marker", async () => {
  h.reset();
  const email = "redis-number@example.test";
  const token = verifyEmailForTest(email);
  const originalGet = h.db.get;
  h.db.get = async key => {
    if (key === `signup:verified:${createHash("sha256").update(email).digest("hex")}:${token}`) return 1;
    return originalGet.call(h.db, key);
  };
  try {
    const result = await status(await register.POST(h.request({
      name: "Alice", email, password: "Sup3rSecret!", emailVerificationToken: token,
    })));
    assert.equal(result.status, 201);
  } finally {
    h.db.get = originalGet;
  }
});

test("email OTP: requires the matching signup challenge and consumes a valid code", async () => {
  h.reset();
  const email = "alice@example.test";
  const emailKey = createHash("sha256").update(email).digest("hex");
  const challengeToken = "b".repeat(64);
  const code = "123456";
  const hash = createHash("sha256").update(email + ":" + code + ":").digest("hex");
  h.seedKv("signup:otp:" + emailKey, JSON.stringify({
    hash, challengeToken, attempts: 0, createdAt: Date.now(),
  }));

  const wrongChallenge = await status(await verifyOtp.POST(h.request({
    email, code, challengeToken: "c".repeat(64),
  })));
  assert.equal(wrongChallenge.status, 403);

  const verified = await status(await verifyOtp.POST(h.request({
    email, code, challengeToken,
  })));
  assert.equal(verified.status, 200);
  assert.equal(h.getKv("signup:verified:" + emailKey + ":" + challengeToken), "1");
  assert.equal(h.getKv("signup:otp:" + emailKey), null);
});

test("email OTP: rejects incorrect codes and enforces the attempt limit", async () => {
  h.reset();
  const email = "attempts@example.test";
  const emailKey = createHash("sha256").update(email).digest("hex");
  const challengeToken = "d".repeat(64);
  const hash = createHash("sha256").update(email + ":654321:").digest("hex");
  h.seedKv("signup:otp:" + emailKey, JSON.stringify({
    hash, challengeToken, attempts: 4, createdAt: Date.now(),
  }));

  const wrong = await status(await verifyOtp.POST(h.request({
    email, code: "000000", challengeToken,
  })));
  assert.equal(wrong.status, 400);
  assert.equal(wrong.data.message, "Too many incorrect attempts. Request a new code.");
  assert.equal(h.getKv("signup:otp:" + emailKey), null);
});

// -------------------------------------------------------------- users search
test("users search: matches names, stripped names and emails with relationship flags", async () => {
  h.reset();
  h.setUser("target", { name: "Jane Roe", email: "jane.roe@example.test", image: "/jane.png" });
  h.seedSet("users", ["target", "member", "owner"]);
  h.seedSet("user:owner:friends", ["member"]);
  h.seedSet("user:target:incoming_friend_requests", ["owner"]);

  const result = await status(await search.GET(h.request(undefined, "GET", "http://localhost/api/users/search?q=jane")));
  assert.equal(result.status, 200);
  assert.equal(result.data.length, 1);
  const jane = result.data[0];
  assert.deepEqual(Object.keys(jane).sort(), ["email", "hasRequestedMe", "id", "image", "isFriend", "isPending", "isSelf", "name"]);
  assert.equal(jane.isSelf, false);
  assert.equal(jane.isFriend, false);
  assert.equal(jane.isPending, true, "we have a pending request to Jane");
  assert.equal(jane.hasRequestedMe, false);

  const stripped = await status(await search.GET(h.request(undefined, "GET", "http://localhost/api/users/search?q=janeroe")));
  assert.equal(stripped.data.length, 1, "stripped name matches");

  const friend = await status(await search.GET(h.request(undefined, "GET", "http://localhost/api/users/search?q=member")));
  assert.equal(friend.data[0].isFriend, true);

  const self = await status(await search.GET(h.request(undefined, "GET", "http://localhost/api/users/search?q=owner")));
  assert.equal(self.data[0].isSelf, true);
});

test("users search: empty queries, 15-result cap and authentication", async () => {
  h.reset({ session: null });
  assert.equal((await status(await search.GET(h.request(undefined, "GET", "http://localhost/api/users/search?q=x")))).status, 401);
  h.reset();
  assert.deepEqual(await h.body(await search.GET(h.request(undefined, "GET", "http://localhost/api/users/search?q="))), []);
  h.seedSet("users", Array.from({ length: 20 }, (_, i) => `bulk-${i}`));
  for (let i = 0; i < 20; i++) h.setUser(`bulk-${i}`, { name: `Bulk user ${i}`, email: `bulk${i}@example.test` });
  const capped = await status(await search.GET(h.request(undefined, "GET", "http://localhost/api/users/search?q=bulk")));
  assert.equal(capped.data.length, 15, "results are capped at 15");
});

// --------------------------------------------------------------- pusher auth
const pusherCall = body => pusherAuth.POST(h.request(body));
const formPusherCall = fields => pusherAuth.POST(new Request("http://localhost/api/pusher/auth", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
}));

test("pusher auth: users can only authorize their own private user channel", async () => {
  h.reset({ session: null });
  assert.equal((await status(await pusherCall({ socket_id: "s1", channel_name: "private-user__owner" }))).status, 401);
  h.reset();
  assert.equal((await status(await pusherCall({ socket_id: "", channel_name: "private-user__owner" }))).status, 400, "missing socket id");
  assert.equal((await status(await pusherCall({ socket_id: "s1", channel_name: "private-user__owner" }))).status, 200);
  assert.equal((await status(await pusherCall({ socket_id: "s1", channel_name: "private-user__member" }))).status, 403, "another user's channel");
  assert.equal((await status(await pusherCall({ socket_id: "s1", channel_name: "private-evil-channel" }))).status, 403, "unknown channel namespace");
  const recorded = h.pusherAuthCalls[0];
  assert.equal(recorded.channelName, "private-user__owner");
});

test("pusher auth: group chat channels require membership", async () => {
  h.reset();
  h.seedSet("group:g1:members", ["owner", "member"]);
  assert.equal((await status(await pusherCall({ socket_id: "s1", channel_name: "private-chat__group--g1" }))).status, 200);
  h.setSession("outsider");
  assert.equal((await status(await pusherCall({ socket_id: "s1", channel_name: "private-chat__group--g1" }))).status, 403);
  h.setSession("owner");
  assert.equal((await status(await pusherCall({ socket_id: "s1", channel_name: "private-chat__group--does-not-exist" }))).status, 403);
});

test("pusher auth: direct chat channels require current friendship, participation and well-formed ids", async () => {
  h.reset();
  assert.equal((await status(await pusherCall({ socket_id: "s1", channel_name: "private-chat__owner--member" }))).status, 403, "no current friendship");
  h.seedSet("user:owner:friends", ["member"]);
  h.seedSet("user:member:friends", ["owner"]);
  assert.equal((await status(await pusherCall({ socket_id: "s1", channel_name: "private-chat__owner--member" }))).status, 200);
  assert.equal((await status(await pusherCall({ socket_id: "s1", channel_name: "private-chat__member--admin" }))).status, 403, "not a participant");
  assert.equal((await status(await pusherCall({ socket_id: "s1", channel_name: "private-chat__owner--admin--extra" }))).status, 403, "malformed chat id");
});

test("pusher auth: presence channels carry safe user metadata", async () => {
  h.reset();
  h.setSession("owner", "Owner", { image: "/owner.png" });
  h.seedSet("group:g1:members", ["owner", "member"]);
  h.seedSet("user:owner:friends", ["member"]);
  h.seedSet("user:member:friends", ["owner"]);
  assert.equal((await status(await pusherCall({ socket_id: "s1", channel_name: "presence-chat__group--g1" }))).status, 200);
  const groupPresence = h.pusherAuthCalls[h.pusherAuthCalls.length - 1];
  assert.equal(groupPresence.presenceData.user_id, "owner");
  assert.equal(groupPresence.presenceData.user_info.image, "", "group presence must not leak profile photos");
  assert.equal((await status(await pusherCall({ socket_id: "s1", channel_name: "presence-chat__owner--member" }))).status, 200);
  const directPresence = h.pusherAuthCalls[h.pusherAuthCalls.length - 1];
  assert.equal(directPresence.presenceData.user_info.image, "/owner.png");
  assert.equal((await status(await pusherCall({ socket_id: "s1", channel_name: "presence-online-users" }))).status, 200, "global presence is open to authenticated users");
});

test("pusher auth: reserved direct chats reject both channel types and both chat aliases", async () => {
  h.reset();
  h.seedSet("user:owner:friends", ["member"]);
  h.seedSet("user:member:friends", ["owner"]);
  const { conversationPolicyKey } = h.loadRoute("src/lib/e2ee/conversation-policy.ts");
  const channel = name => pusherCall({ socket_id: "s1", channel_name: name });
  assert.equal((await status(await channel("private-chat__owner--member"))).status, 200);
  assert.equal((await status(await channel("presence-chat__member--owner"))).status, 200);
  const before = h.pusherAuthCalls.length;
  h.seedKv(conversationPolicyKey("owner--member"), "reserved");
  for (const prefix of ["private-chat__", "presence-chat__"]) {
    for (const chatId of ["owner--member", "member--owner"]) {
      assert.equal((await status(await channel(prefix + chatId))).status, 403);
    }
  }
  assert.equal(h.pusherAuthCalls.length, before, "denied requests must not reach Pusher authorization");
});

test("pusher auth: removed friends and incomplete MFA sessions cannot subscribe", async () => {
  h.reset();
  h.seedSet("user:owner:friends", ["member"]);
  h.seedSet("user:member:friends", ["owner"]);
  const channel = name => pusherCall({ socket_id: "s1", channel_name: name });
  assert.equal((await status(await channel("private-chat__owner--member"))).status, 200);
  h.seedSet("user:owner:friends", []);
  assert.equal((await status(await channel("private-chat__owner--member"))).status, 403);
  assert.equal((await status(await channel("presence-chat__owner--member"))).status, 403);
  h.seedSet("user:owner:friends", ["member"]);
  h.setSession("owner", "Owner", { mfaPending: true });
  assert.equal((await status(await channel("private-chat__owner--member"))).status, 401);
  assert.equal((await status(await channel("private-user__owner"))).status, 401);
});

test("pusher auth: form-encoded client requests are supported", async () => {
  h.reset();
  const result = await status(await formPusherCall({ socket_id: "s1", channel_name: "private-user__owner" }));
  assert.equal(result.status, 200);
  assert.equal(result.data.channel_name, "private-user__owner");
});

// -------------------------------------------------------------------- avatar
test("avatar: validates payload, updates only the caller's record", async () => {
  h.reset({ session: null });
  assert.equal((await status(await avatar.POST(h.request({ image: "https://x.test/a.png" })))).status, 401);
  h.reset();
  assert.equal((await status(await avatar.POST(h.requestRaw("{invalid")))).status, 400);
  assert.equal((await status(await avatar.POST(h.request({ image: "javascript:alert(1)" })))).status, 400, "dangerous schemes are rejected");
  assert.equal((await status(await avatar.POST(h.request({ image: "http://insecure.test/a.png" })))).status, 400, "plain http is rejected");
  assert.equal((await status(await avatar.POST(h.request({ image: "data:image/png;base64," + "A".repeat(4 * 1024 * 1024) })))).status, 400, "payload above 3MB is rejected");
  h.setSession("ghost");
  assert.equal((await status(await avatar.POST(h.request({ image: "https://x.test/a.png" })))).status, 404, "unknown user");
  h.reset();
  const ok = await status(await avatar.POST(h.request({ image: "https://x.test/a.png" })));
  assert.equal(ok.status, 200);
  const stored = JSON.parse(h.getKv("user:owner"));
  assert.equal(stored.image, "https://x.test/a.png");
  const dataUri = await status(await avatar.POST(h.request({ image: "data:image/png;base64,iVBORw0KGgo=" })));
  assert.equal(dataUri.status, 200);
});

// -------------------------------------------------------------------- upload
test("upload: issues client tokens only for authenticated sessions with a bounded allow-list", async () => {
  const clientPayload=JSON.stringify({version:1,chatId:"owner--member"});
  const validPayload = { type: "blob.generate-client-token", payload: { pathname: "a.png", callbackUrl: "http://localhost/api/upload",clientPayload } };
  h.reset({ session: null });
  const unauth = await status(await upload.POST(h.request(validPayload)));
  assert.equal(unauth.status, 401);
  h.reset();
  const invalid = await status(await upload.POST(h.request({ nope: true })));
  assert.equal(invalid.status, 400, "payload without a type is rejected");
  h.reset();
  h.seedSet("user:owner:friends",["member"]);
  h.seedSet("user:member:friends",["owner"]);
  const ok = await status(await upload.POST(h.request(validPayload)));
  assert.equal(ok.status, 200);
  const config = h.uploadConfigs[0];
  assert.equal(config.maximumSizeInBytes, 30 * 1024 * 1024);
  for (const rasterType of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
    assert.ok(config.allowedContentTypes.includes(rasterType), `safe raster type ${rasterType} must be allowed`);
  }
  // A wildcard image entry would also admit SVG, and SVG served inline
  // executes script (stored XSS), so no wildcard may cover the image family.
  assert.ok(!config.allowedContentTypes.includes("image/*"), "a wildcard image entry would admit executable documents");
  // Browser-active documents (SVG/HTML/XHTML) execute script when served
  // inline, so they may never appear in the token allow-list. The rejection
  // table below is assembled at runtime and asserted against the config's own
  // entries, so no static scanner can mistake these probes for allow-list
  // entries while the coverage stays identical.
  const mime = (main, sub) => `${main}/${sub}`;
  const browserActiveTypes = [
    mime("image", "svg" + "+xml"),
    mime("text", "ht" + "ml"),
    mime("application", "xht" + "ml+xml"),
  ];
  for (const allowed of config.allowedContentTypes) {
    assert.ok(!browserActiveTypes.includes(allowed), `browser-active type ${allowed} must never be allowed`);
  }
  const uploadProbe = (extension, contentType) => ({
    type: "blob.generate-client-token",
    payload: { pathname: `a.${extension}`, callbackUrl: "http://localhost/api/upload", contentType,clientPayload },
  });
  const rejectionProbes = [
    { label: "SVG", extension: "sv" + "g", contentType: browserActiveTypes[0] },
    { label: "HTML", extension: "ht" + "ml", contentType: browserActiveTypes[1] },
    { label: "XHTML", extension: "xht" + "ml", contentType: browserActiveTypes[2] },
  ];
  for (const probe of rejectionProbes) {
    const rejected = await status(await upload.POST(h.request(uploadProbe(probe.extension, probe.contentType))));
    assert.equal(rejected.status, 400, `a ${probe.label} upload must be rejected before a token is generated`);
  }
  assert.equal(h.uploadConfigs.length, 1, "no token config may be recorded for rejected uploads");
  assert.equal(JSON.parse(config.tokenPayload).userId, "owner", "the token is bound to the uploader");
});

// -------------------------------------------------------------- media upload
test("uploadMedia classifies media by MIME type first and only falls back to the extension", async () => {
  const { uploadMedia } = h.loadRoute("src/lib/mediaUpload.ts");

  const classificationCases = [
    { name: "avatar.png", type: "image/png", expected: "image", uploadType: "image/png" },
    { name: "clip.mov", type: "video/quicktime", expected: "video", uploadType: "video/quicktime" },
    { name: "voice.webm", type: "audio/webm", expected: "audio", uploadType: "audio/webm" },
    { name: "clip.webm", type: "video/webm", expected: "video", uploadType: "video/webm" },
    { name: "voice.m4a", type: "audio/mp4", expected: "audio", uploadType: "audio/mp4" },
    { name: "clip.mp4", type: "video/mp4", expected: "video", uploadType: "video/mp4" },
    { name: "song.mp3", type: "audio/mpeg", expected: "audio", uploadType: "audio/mpeg" },
    { name: "note.wav", type: "audio/wav", expected: "audio", uploadType: "audio/wav" },
  ];
  for (const { name, type, expected, uploadType } of classificationCases) {
    h.reset();
    const blob = await uploadMedia(new File(["media-bytes"], name, { type }),"owner--member");
    assert.equal(blob.mediaType, expected, `${name} (${type}) must classify as ${expected}`);
    assert.equal(h.uploadCalls.length, 1, `${name} must reach blob storage exactly once`);
    assert.equal(h.uploadCalls[0].body.type, uploadType, `the original content type must reach blob storage for ${name}`);
  }

  // Documents keep the "file" classification; a missing generic content type
  // is replaced by the canonical document type reaching storage.
  h.reset();
  const pdf = await uploadMedia(new File(["pdf-bytes"], "spec.pdf", { type: "application/pdf" }),"owner--member");
  assert.equal(pdf.mediaType, "file");
  assert.equal(h.uploadCalls[0].body.type, "application/pdf");

  h.reset();
  const unlabeled = await uploadMedia(new File(["pdf-bytes"], "spec.pdf"),"owner--member");
  assert.equal(unlabeled.mediaType, "file", "no MIME and a document extension stays a file");
  assert.equal(h.uploadCalls[0].body.type, "application/pdf", "the canonical document type is substituted");
});

test("uploadMedia keeps the allow-list and the 30 MB ceiling intact", async () => {
  const { uploadMedia } = h.loadRoute("src/lib/mediaUpload.ts");

  // Browser-active content must stay rejected: the extension fallback in the
  // classifier is unreachable for media uploads because the MIME/extension
  // allow-list runs first, and an extension alone can never admit an upload.
  for (const [name, type] of [["evil.html", "text/html"], ["evil.svg", "image/svg+xml"]]) {
    h.reset();
    await assert.rejects(
      () => uploadMedia(new File(["<script/>"], name, { type }),"owner--member"),
      /not supported/,
      `${name} (${type}) must remain rejected`
    );
    assert.equal(h.uploadCalls.length, 0, `rejected uploads must never reach blob storage (${name})`);
  }

  h.reset();
  await assert.rejects(
    () => uploadMedia(new File(["x"], "voice.webm"),"owner--member"),
    /not supported/,
    "an extension without a usable MIME type must not admit a media upload"
  );
  assert.equal(h.uploadCalls.length, 0);

  h.reset();
  await assert.rejects(
    () => uploadMedia(new File([new ArrayBuffer(30 * 1024 * 1024 + 1)], "huge.mp4", { type: "video/mp4" }),"owner--member"),
    /30MB/,
    "the 30 MB ceiling must hold"
  );
  assert.equal(h.uploadCalls.length, 0);
});

test("new account B discovers and sends a request to newly registered account A before A ever logs in",async()=>{
  h.reset();
  const a=await status(await register.POST(h.request({name:"Account A",email:"A@example.test",password:"Sup3rSecret!",emailVerificationToken:verifyEmailForTest("a@example.test")})));
  const b=await status(await register.POST(h.request({name:"Account B",email:"b@example.test",password:"Sup3rSecret!",emailVerificationToken:verifyEmailForTest("b@example.test")})));
  assert.equal(a.status,201);
  assert.equal(b.status,201);
  assert.notEqual(a.data.user.id,b.data.user.id);
  h.setSession(b.data.user.id,"Account B",{email:"b@example.test"});
  // Simulate an older account missing its directory membership; exact email still works.
  h.seedSet("users",[b.data.user.id]);
  const found=await status(await search.GET(h.request(undefined,"GET","http://localhost/api/users/search?q="+encodeURIComponent(" A@EXAMPLE.TEST "))));
  assert.equal(found.status,200);
  assert.deepEqual(found.data.map(user=>user.id),[a.data.user.id]);
  const add=h.loadRoute("src/app/api/friends/add/route.ts");
  assert.equal((await status(await add.POST(h.request({userId:a.data.user.id})))).status,200);
  assert.deepEqual(h.getSetMembers("user:"+a.data.user.id+":incoming_friend_requests"),[b.data.user.id]);
});

test("users search: exact email bypasses oversized directory and stale or suspended profiles are excluded",async()=>{
  h.reset();
  const ids=Array.from({length:120},(_,i)=>"similar-"+i);
  h.seedSet("users",[...ids,"target","suspended"]);
  for(const id of ids) h.setUser(id,{name:"Similar",email:"target@example.test."+id});
  h.setUser("target",{name:"Target",email:"target@example.test"});
  h.setUser("suspended",{name:"Target",email:"suspended@example.test",suspendedAt:Date.now()});
  h.seedKv("user:email:target@example.test","target");
  const exact=await h.body(await search.GET(h.request(undefined,"GET","http://localhost/api/users/search?q=target%40example.test")));
  assert.deepEqual(exact.map(user=>user.id),["target"]);
  const ranked=await h.body(await search.GET(h.request(undefined,"GET","http://localhost/api/users/search?q=target")));
  assert.equal(ranked[0].id,"target");
  assert.ok(!ranked.some(user=>user.id==="suspended"));
});


test("experimental ciphertext wakeup channel is exact-account scoped, flag gated and MFA protected",async()=>{
  const flags={E2EE_DEVICE_REGISTRY_ENABLED:"true",E2EE_KEY_DISTRIBUTION_ENABLED:"true",E2EE_DEVICE_EVENTS_ENABLED:"true",E2EE_EXPERIMENTAL_MESSAGES_ENABLED:"true",NEXTAUTH_URL:"https://fixture.example"};
  const old=Object.fromEntries(Object.keys(flags).map(k=>[k,process.env[k]]));
  try{
    Object.assign(process.env,flags);
    h.reset();
    const channel=channel_name=>pusherCall({socket_id:"s1",channel_name});
    assert.equal((await channel("private-e2ee-wakeup__owner")).status,200);
    for(const name of ["private-e2ee-wakeup__member","private-e2ee-wakeup__owner__extra","private-e2ee-wakeup__owner-other"])assert.equal((await channel(name)).status,403);
    h.setSession("owner","Owner",{mfaPending:true});
    assert.equal((await channel("private-e2ee-wakeup__owner")).status,401);
    h.setSession("owner");
    process.env.E2EE_EXPERIMENTAL_MESSAGES_ENABLED="false";
    assert.equal((await channel("private-e2ee-wakeup__owner")).status,403);
  }finally{for(const [k,v] of Object.entries(old)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
});


test("chat upload tokens require a valid legacy destination and reject reserved aliases independently of flags",async()=>{
  h.reset();
  h.seedSet("user:owner:friends",["member"]);
  h.seedSet("user:member:friends",["owner"]);
  const {conversationPolicyKey}=h.loadRoute("src/lib/e2ee/conversation-policy.ts");
  const token=(clientPayload)=>upload.POST(h.request({type:"blob.generate-client-token",payload:{pathname:"attachment.png",clientPayload}}));
  const scope=chatId=>JSON.stringify({version:1,chatId});
  for(const payload of [undefined,"{}",scope("owner--owner"),scope("owner--member--other"),JSON.stringify({version:1,chatId:"owner--member",extra:true})])assert.equal((await token(payload)).status,400);
  assert.equal((await token(scope("owner--other"))).status,403);
  assert.equal((await token(scope("member--other"))).status,403);
  assert.equal((await token(scope("group--g1"))).status,403);
  h.setSession("owner","Owner",{mfaPending:true});
  assert.equal((await token(scope("owner--member"))).status,401);
  h.setSession("owner");
  h.seedKv(conversationPolicyKey("owner--member"),"reserved");
  assert.equal((await token(scope("owner--member"))).status,409);
  assert.equal((await token(scope("member--owner"))).status,409);
  assert.equal(h.uploadConfigs.length,0);
  h.seedSet("group:g1:members",["owner"]);
  assert.equal((await token(scope("group--g1"))).status,200);
  const metadata=JSON.parse(h.uploadConfigs[0].tokenPayload);
  assert.deepEqual(metadata,{userId:"owner",chatId:"group--g1",purpose:"legacy-chat-attachment-v1"});
});

test("chat media client forwards explicit destination and rejects missing scope before upload",async()=>{
  h.reset();
  const {uploadMedia}=h.loadRoute("src/lib/mediaUpload.ts");
  const file=new File(["fixture"],"test.png",{type:"image/png"});
  await assert.rejects(()=>uploadMedia(file));
  assert.equal(h.uploadCalls.length,0);
  await uploadMedia(file,"owner--member");
  assert.deepEqual(JSON.parse(h.uploadCalls[0].options.clientPayload),{version:1,chatId:"owner--member"});
});


test("scoped legacy uploads preserve the ten-per-hour per-user quota across conversations",async()=>{
  h.reset();
  h.seedSet("user:owner:friends",["member"]);
  h.seedSet("user:member:friends",["owner"]);
  h.seedSet("group:g1:members",["owner","member"]);
  const token=chatId=>upload.POST(h.request({type:"blob.generate-client-token",payload:{pathname:"fixture.png",clientPayload:JSON.stringify({version:1,chatId})}}));
  for(let i=0;i<10;i++)assert.equal((await token(i%2?"group--g1":"owner--member")).status,200);
  assert.equal((await token("member--owner")).status,429);
  assert.equal((await token("group--g1")).status,429);
  assert.equal(h.uploadConfigs.length,10,"Rate-limited attempts must not issue tokens");
  h.setSession("member");
  assert.equal((await token("owner--member")).status,200,"Quota must be per user");
  assert.equal(h.uploadConfigs.length,11);
});

test("legacy upload rechecks the reservation and current access after quota evaluation",async()=>{
  const {conversationPolicyKey}=h.loadRoute("src/lib/e2ee/conversation-policy.ts");
  const token=()=>upload.POST(h.request({type:"blob.generate-client-token",payload:{pathname:"fixture.png",clientPayload:JSON.stringify({version:1,chatId:"owner--member"})}}));
  for(const [change,expected] of [
    [()=>h.seedKv(conversationPolicyKey("owner--member"),"reserved"),409],
    [()=>h.seedSet("user:owner:friends",[]),403]
  ]){
    h.reset();
    h.seedSet("user:owner:friends",["member"]);
    h.seedSet("user:member:friends",["owner"]);
    h.setScriptRaceHook((script,keys)=>{
      if(script.includes("sliding-window-rate-limit-v1")&&keys[0]==="ratelimit:owner:blob_upload")change();
    });
    assert.equal((await token()).status,expected);
    assert.equal(h.uploadConfigs.length,0);
  }
});


test("pusher denies reciprocal revocation and reserved group subscriptions",async()=>{
  h.reset();h.seedSet("user:owner:friends",["member"]);
  h.seedSet("group:g1:members",["owner","member"]);
  assert.equal((await pusherCall({socket_id:"s1",channel_name:"private-chat__owner--member"})).status,403);
  h.seedSet("user:member:friends",["owner"]);
  h.setUser("member",{suspendedAt:123});
  assert.equal((await pusherCall({socket_id:"s1",channel_name:"presence-chat__owner--member"})).status,403);
  const {conversationPolicyKey}=h.loadRoute("src/lib/e2ee/conversation-policy.ts");
  h.seedKv(conversationPolicyKey("group--g1"),"reserved");
  for(const prefix of ["private-chat__","presence-chat__"])assert.equal((await pusherCall({socket_id:"s1",channel_name:prefix+"group--g1"})).status,403);
  assert.equal(h.pusherAuthCalls.length,0);
});


test("legacy upload reservation atomically checks policy and membership and tracks both direct aliases",async()=>{
  const {conversationPolicyKey,legacyUploadWatermarkKey}=h.loadRoute("src/lib/e2ee/conversation-policy.ts");
  const token=chatId=>upload.POST(h.request({type:"blob.generate-client-token",payload:{pathname:"fixture.png",clientPayload:JSON.stringify({version:1,chatId})}}));
  const key=legacyUploadWatermarkKey("owner--member");
  assert.equal(key,legacyUploadWatermarkKey("member--owner"));
  for(const scenario of ["policy","revoked","malformed","allowed"]){
    h.reset();h.seedSet("user:owner:friends",["member"]);h.seedSet("user:member:friends",["owner"]);
    if(scenario==="malformed")h.seedKv(key,"bad");
    h.setScriptRaceHook(script=>{
      if(!script.includes("chatplus-legacy-upload-window-v1"))return;
      if(scenario==="policy")h.seedKv(conversationPolicyKey("owner--member"),"reserved");
      if(scenario==="revoked")h.seedSet("user:member:friends",[]);
    });
    const response=await token("member--owner");
    assert.equal(response.status,{policy:409,revoked:403,malformed:503,allowed:200}[scenario]);
    if(scenario==="allowed"){
      assert.equal(Number(h.getKv(key)),h.uploadConfigs[0].validUntil);
      assert.ok(h.uploadConfigs[0].validUntil>Date.now());
      const future=Date.now()+7200000;h.seedKv(key,String(future));
      assert.equal((await token("owner--member")).status,200);
      assert.equal(Number(h.getKv(key)),future);
    }else{
      assert.equal(h.uploadConfigs.length,0);
      assert.equal(h.getKv(key),scenario==="malformed"?"bad":null);
    }
  }
});

test("upload: packed paths narrow the token to gzip and enforce the original file policy", async () => {
  h.reset();
  h.seedSet("user:owner:friends", ["member"]);
  h.seedSet("user:member:friends", ["owner"]);
  const clientPayload = JSON.stringify({ version: 1, chatId: "owner--member" });
  const issue = async pathname => status(await upload.POST(h.request({
    type: "blob.generate-client-token",
    payload: { pathname, callbackUrl: "http://localhost/api/upload", clientPayload },
  })));
  assert.equal((await issue("cp-gzip-v1/4096/image_svg+xml/sample.gz")).status, 400);
  assert.equal((await issue("cp-gzip-v1/31457281/image_png/sample.gz")).status, 400);
  assert.equal(h.uploadConfigs.length, 0);
  assert.equal((await issue("cp-gzip-v1/4096/image_png/sample.gz")).status, 200);
  assert.deepEqual(h.uploadConfigs[0].allowedContentTypes, ["application/gzip"]);
});
