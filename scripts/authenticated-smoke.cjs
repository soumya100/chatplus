const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const { request } = require("playwright");
const bcrypt = require("bcryptjs");
const { Redis } = require("@upstash/redis");

const origin = "http://127.0.0.1:3101";
const redisUrl = "http://127.0.0.1:8079";
const prefix = "ci-smoke:";

async function main() {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.NEXTAUTH_URL, origin);
  assert.equal(process.env.UPSTASH_REDIS_REST_URL, redisUrl);
  assert.equal(process.env.REDIS_KEY_PREFIX, prefix);
  const db = new Redis({ url: redisUrl, token: process.env.UPSTASH_REDIS_REST_TOKEN });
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
    const email = id + "@example.invalid";
    const password = randomBytes(24).toString("hex");
    await db.set(prefix + "user:" + id, { id, email, name: role, password: await bcrypt.hash(password, 12) });
    await db.set(prefix + "user:email:" + email, id);
    const client = await request.newContext({ baseURL: origin, maxRedirects: 0 });
    contexts.push(client);
    await check(client.post("/api/auth/callback/credentials", {
      form: { csrfToken: await csrf(client), callbackUrl: origin + "/dashboard", json: "true", email, password },
    }), 200, role + " credentials");
    const session = await (await check(client.get("/api/auth/session"), 200, role + " session")).json();
    assert.ok(session.user?.id === id && !session.user.mfaPending && !session.user.isSuperAdmin, role + " session identity");
    return { id, client };
  }

  try {
    assert.equal(await db.ping(), "PONG");
    const member = await login("member");
    const outsider = await login("outsider");
    const gid = randomUUID();
    const creator = randomUUID();
    const group = { id: gid, name: "CI group", creatorId: creator, adminIds: [creator], memberIds: [creator, member.id] };
    await db.set(prefix + "user:" + creator, { id: creator, name: "Creator" });
    await db.set(prefix + "group:" + gid, group);
    await db.sadd(prefix + "group:" + gid + ":members", ...group.memberIds);
    await db.sadd(prefix + "user:" + member.id + ":groups", gid);
    const chat = "group--" + gid;
    const message = { id: randomUUID(), senderId: creator, receiverId: chat, text: "CI history fixture", timestamp: Date.now() };
    await db.zadd(prefix + "chat:" + chat + ":messages", { score: message.timestamp, member: message });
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
    await check(member.client.post("/api/auth/signout", {
      form: { csrfToken: await csrf(member.client), json: "true", callbackUrl: origin + "/login" },
    }), 200, "logout");
    await check(member.client.get(history), 401, "history after logout");
    assert.ok((await get(outsider, "/api/auth/session")).user?.id === outsider.id);
    console.log("Authenticated smoke passed: separate sessions, group roster, message history, outsider denial and logout.");
  } finally {
    await Promise.all(contexts.map(client => client.dispose()));
  }
}

main().catch(error => {
  console.error("Authenticated smoke failed:", error.name, error.code === "ERR_ASSERTION" ? error.message.split("\n")[0] : error.stack?.split("\n").find(line => line.includes("authenticated-smoke.cjs")));
  process.exitCode = 1;
});
