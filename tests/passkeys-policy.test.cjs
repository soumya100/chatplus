const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const { createHash } = require("node:crypto");

function loadPolicy() {
  const records = new Map();
  const db = {
    async set(key, value, options) {
      if (options.nx && records.has(key)) return null;
      records.set(key, { value, expires: Date.now() + options.ex * 1000 });
      return "OK";
    },
    async eval(script, keys) {
      const entry = records.get(keys[0]);
      records.delete(keys[0]);
      return entry && entry.expires > Date.now() ? entry.value : null;
    }
  };
  const source = fs.readFileSync("src/lib/passkey-policy.ts", "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(name => name === "./db" ? { db } : require(name), mod, mod.exports);
  return { policy: mod.exports, records };
}

function withConfig(t) {
  const previous = [process.env.PASSKEYS_ENABLED, process.env.PASSKEY_ORIGIN];
  t.after(() => {
    for (const [i, name] of ["PASSKEYS_ENABLED", "PASSKEY_ORIGIN"].entries()) {
      if (previous[i] === undefined) delete process.env[name];
      else process.env[name] = previous[i];
    }
  });
  process.env.PASSKEYS_ENABLED = "true";
  process.env.PASSKEY_ORIGIN = "https://chat.example.test";
  return loadPolicy();
}

test("passkey policy fails closed for disabled, missing or unsafe configuration", t => {
  const { policy } = withConfig(t);
  assert.deepEqual(policy.passkeyPolicy(), { origin: "https://chat.example.test", rpID: "chat.example.test", rpName: "ChatPlus" });
  for (const origin of ["http://chat.example.test", "https://chat.example.test/path", "https://chat.example.test/", "invalid", ""]) {
    process.env.PASSKEY_ORIGIN = origin;
    assert.throws(() => policy.passkeyPolicy());
  }
  process.env.PASSKEY_ORIGIN = "http://localhost:3100";
  assert.equal(policy.passkeyPolicy().rpID, "localhost");
  process.env.PASSKEYS_ENABLED = "false";
  assert.throws(() => policy.passkeyPolicy());
});

test("passkey origin validation ignores spoofed host and rejects absent or foreign origin", t => {
  const { policy } = withConfig(t);
  for (const origin of [undefined, "null", "https://other.example.test", "https://chat.example.test:8443"]) {
    const headers = { host: "chat.example.test" };
    if (origin !== undefined) headers.origin = origin;
    assert.throws(() => policy.requirePasskeyOrigin(new Request("https://chat.example.test/api/auth/passkeys", { headers })));
  }
  assert.equal(policy.requirePasskeyOrigin(new Request("https://chat.example.test/api/auth/passkeys", { headers: { origin: "https://chat.example.test", host: "other.example.test" } })).rpID, "chat.example.test");
});

test("passkey management rejects missing, pending, expired and future sessions", t => {
  const { policy } = withConfig(t);
  const now = Date.now();
  for (const user of [undefined, {}, { id: "owner", authenticatedAt: now, mfaPending: true }, { id: "owner", authenticatedAt: now - 601000 }, { id: "owner", authenticatedAt: now + 60000 }, { id: "owner", authenticatedAt: NaN }]) {
    assert.throws(() => policy.requireRecentPasskeySession(user));
  }
  assert.equal(policy.requireRecentPasskeySession({ id: "owner", authenticatedAt: now }), "owner");
});

test("challenge policy binds purpose, origin and owner and consumes records only once", async t => {
  const { policy, records } = withConfig(t);
  const record = { purpose: "register", challenge: "fixture", userId: "owner", authVersion: 2, origin: "https://chat.example.test" };
  for (const [purpose, origin, owner] of [["login", record.origin, "owner"], ["register", "https://other.example.test", "owner"], ["register", record.origin, "other"]]) {
    const id = await policy.storePasskeyChallenge(record);
    await assert.rejects(policy.consumePasskeyChallenge(id, purpose, origin, owner));
    await assert.rejects(policy.consumePasskeyChallenge(id, "register", record.origin, "owner"));
  }
  const id = await policy.storePasskeyChallenge(record);
  assert.match(id, /^[a-f0-9]{64}$/);
  const key = "passkey:challenge:" + createHash("sha256").update(id).digest("hex");
  assert.ok(records.has(key));
  assert.deepEqual(await policy.consumePasskeyChallenge(id, "register", record.origin, "owner"), record);
  await assert.rejects(policy.consumePasskeyChallenge(id, "register", record.origin, "owner"));
  const expired = await policy.storePasskeyChallenge(record);
  records.get("passkey:challenge:" + createHash("sha256").update(expired).digest("hex")).expires = Date.now() - 1;
  await assert.rejects(policy.consumePasskeyChallenge(expired, "register", record.origin, "owner"));
  await assert.rejects(policy.consumePasskeyChallenge("invalid", "register", record.origin, "owner"));
});
