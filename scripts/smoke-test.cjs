const assert = require("node:assert/strict");

const baseUrl = (process.env.CHATAPP_SMOKE_URL || "http://127.0.0.1:3100").replace(/\/$/, "");

async function check(name, path, options, expectedStatus) {
  const response = await fetch(`${baseUrl}${path}`, { redirect: "manual", ...options });
  assert.equal(response.status, expectedStatus, `${name}: unexpected HTTP status ${response.status}`);
  return response;
}

async function checkSignedOutRouting(base, request = fetch) {
  const origin = new URL(base).origin;
  const get = path => request(origin + path, { redirect: "manual" });
  const dashboard = await get("/dashboard");
  assert.ok([302, 303, 307, 308].includes(dashboard.status), "Expected dashboard redirect");
  const target = new URL(dashboard.headers.get("location") || "/", origin);
  assert.ok(target.origin === origin && target.pathname === "/login" &&
    !target.username && !target.password, "Dashboard must redirect to the local login page");

  const providers = await get("/api/auth/providers");
  assert.equal(providers.status, 200, "Provider discovery failed");
  const data = await providers.json();
  assert.ok(data?.credentials?.callbackUrl === origin + "/api/auth/callback/credentials",
    "Unexpected credentials callback origin or path");
  const session = await get("/api/auth/session");
  assert.equal(session.status, 200, "Session discovery failed");
  const anonymous = await session.json();
  assert.ok(anonymous && typeof anonymous === "object" && !Array.isArray(anonymous) &&
    Object.keys(anonymous).length === 0, "Expected an empty signed-out session");
  const friends = await get("/api/friends/list");
  assert.equal(friends.status, 401, "Friend list must require authentication");
}

async function main() {
  if (process.argv.includes("--signed-out-only")) {
    await checkSignedOutRouting(baseUrl);
    console.log("Signed-out routing checks passed.");
    return;
  }
  const login = await check("login page", "/login", {}, 200);
  assert.match(login.headers.get("content-type") || "", /text\/html/);

  const signup = await check("signup page", "/signup", {}, 200);
  assert.match(signup.headers.get("content-type") || "", /text\/html/);
  const forgotPassword = await check("forgot password page", "/forgot-password", {}, 200);
  assert.match(forgotPassword.headers.get("content-type") || "", /text\/html/);
  const resetPassword = await check("reset password page", "/reset-password?token=invalid&email=smoke%40example.test", {}, 200);
  assert.match(resetPassword.headers.get("content-type") || "", /text\/html/);

  for (const page of [login, signup, forgotPassword, resetPassword]) {
    assert.equal(page.headers.has("x-powered-by"), false, "Framework disclosure on auth page");
    assert.equal(page.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(page.headers.get("cross-origin-opener-policy"), "same-origin-allow-popups");
    const policy = (page.headers.get("content-security-policy") || "").split(";").map(part => part.trim());
    for (const directive of ["base-uri", "object-src", "frame-ancestors", "script-src-attr"]) {
      assert.ok(policy.includes(directive + " 'none'"), "Missing auth page restriction: " + directive);
    }
  }

  const dashboard = await fetch(`${baseUrl}/dashboard`, { redirect: "manual" });
  assert.ok([302, 303, 307, 308].includes(dashboard.status), "unauthenticated dashboard access must redirect");
  assert.match(dashboard.headers.get("location") || "", /login/);

  const providers = await check("NextAuth provider discovery", "/api/auth/providers", {}, 200);
  const providerData = await providers.json();
  assert.equal(typeof providerData, "object");

  const csrf = await check("NextAuth CSRF endpoint", "/api/auth/csrf", {}, 200);
  assert.equal(typeof (await csrf.json()).csrfToken, "string");

  // Passkey login must reject a foreign origin before allocating challenges.
  const passkeyAvailability = await check("passkey availability", "/api/auth/passkeys/login", {}, 200);
  assert.equal(typeof (await passkeyAvailability.json()).enabled, "boolean");
  const foreignOrigin = { method: "POST", headers: { "content-type": "application/json", origin: "https://foreign.example.test" }, body: JSON.stringify({ action: "options" }) };
  await check("passkey login rejects foreign origin", "/api/auth/passkeys/login", foreignOrigin, 400);
  await check("passkey management rejects foreign origin", "/api/auth/passkeys", foreignOrigin, 400);

  const protectedRequests = [
    ["passkey management requires session", "/api/auth/passkeys", { method: "GET" }],
    ["group member profiles", "/api/group/smoke-group/members", { method: "GET" }],
    ["group management", "/api/group/smoke-group/manage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "leave" }) }],
    ["group activity read", "/api/group/smoke-group/features", { method: "GET" }],
    ["group activity write", "/api/group/smoke-group/features", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "announce", text: "smoke" }) }],
    ["event creation auth boundary", "/api/group/smoke-group/features", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "createEvent", title: "Smoke event", startsAt: Date.now() + 60000, timeOptions: [Date.now() + 120000, Date.now() + 180000] }) }],
    ["event time vote auth boundary", "/api/group/smoke-group/features", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "voteEvent", eventId: "smoke-event", optionIds: ["smoke-slot"] }) }],
    ["event RSVP auth boundary", "/api/group/smoke-group/features", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "respondEvent", eventId: "smoke-event", response: "going" }) }],
    ["pinned message read", "/api/group/smoke-group/pin", { method: "GET" }],
    ["pinned message write", "/api/group/smoke-group/pin", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messageId: "smoke", pinned: true }) }],
    ["group preference read", "/api/user/group-preferences?groupId=smoke-group", { method: "GET" }],
    ["group preference write", "/api/user/group-preferences", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ groupId: "smoke-group", notifications: "muted" }) }],
    ["member invitation", "/api/group/members/add", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ groupId: "smoke-group", memberIds: ["smoke-user"] }) }],
    ["group creation", "/api/group/create", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Smoke group" }) }],
    ["group listing", "/api/group/list", { method: "GET" }],
    ["message send", "/api/message/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chatId: "smoke-a--smoke-b", text: "smoke" }) }],
    ["message edit", "/api/message/edit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messageId: "smoke", chatId: "smoke-a--smoke-b", newText: "smoke" }) }],
    ["message delete", "/api/message/delete", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messageId: "smoke", chatId: "smoke-a--smoke-b" }) }],
    ["message react", "/api/message/react", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messageId: "smoke", chatId: "smoke-a--smoke-b", emoji: "👍" }) }],
    ["message read", "/api/message/read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chatId: "smoke-a--smoke-b" }) }],
    ["message history", "/api/message/history?chatId=smoke-a--smoke-b", { method: "GET" }],
    ["message search", "/api/message/search?chatId=smoke-a--smoke-b&query=smoke", { method: "GET" }],
    ["message typing", "/api/message/typing", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chatId: "smoke-a--smoke-b", isTyping: true }) }],
    ["friend request", "/api/friends/add", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "smoke@example.test" }) }],
    ["friend accept", "/api/friends/accept", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "smoke-user" }) }],
    ["friend deny", "/api/friends/deny", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "smoke-user" }) }],
    ["friend list", "/api/friends/list", { method: "GET" }],
    ["community list", "/api/community", { method: "GET" }],
    ["community announcement access", "/api/community/smoke-community/announcements", { method: "GET" }],
    ["community create", "/api/community", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Smoke community" }) }],
    ["community mutation", "/api/community/smoke-community", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "leave" }) }],
    ["community group creation", "/api/community/smoke-community/groups", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Smoke group", memberIds: [] }) }],
    ["users search", "/api/users/search?q=smoke", { method: "GET" }],
    ["SuperAdmin access boundary", "/api/superadmin/overview", { method: "GET" }],
    ["SuperAdmin audit boundary", "/api/superadmin/audit", { method: "GET" }],
    ["avatar update", "/api/user/avatar", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ image: "https://smoke.example.test/a.png" }) }],
    ["pusher channel auth", "/api/pusher/auth", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ socket_id: "smoke-socket", channel_name: "private-user__smoke" }) }],
    ["upload token", "/api/upload", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "blob.generate-client-token", payload: { pathname: "smoke.png", callbackUrl: "http://127.0.0.1:3100/api/upload" } }) }],
    ["cron cleanup (fail closed without secret)", "/api/cron/cleanup-expired-messages", { method: "GET" }],
  ];

  for (const [name, path, options] of protectedRequests) {
    await check(name, path, options, name === "SuperAdmin access boundary" || name === "SuperAdmin audit boundary" ? 404 : 401);
  }

  const resetRequest = await check("password reset request privacy", "/api/auth/password-reset/request", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "nonexistent-smoke@example.test" }) }, 200);
  assert.match((await resetRequest.json()).message || "", /If an account matches/);
  await check("password reset confirmation rejects invalid token", "/api/auth/password-reset/confirm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "smoke@example.test", token: "invalid", password: "StrongPass123!" }) }, 400);

  console.log(`Smoke checks passed: 6 public/auth pages, 1 middleware redirect, ${protectedRequests.length} protected API checks plus password-reset privacy, token validation and passkey origin checks.`);
}

module.exports = { checkSignedOutRouting };
if (require.main === module) main().catch(error => {
  if (process.argv.includes("--signed-out-only")) {
    console.error("Signed-out routing failed:", error.code === "ERR_ASSERTION" ? error.message : "Request or response error");
  } else {
    console.error("Smoke test failed:", error);
  }
  process.exitCode = 1;
});
