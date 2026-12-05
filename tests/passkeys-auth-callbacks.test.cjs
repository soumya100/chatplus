const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");

const origin = "https://chat.example.test";
const ticketId = "a".repeat(64);
const credentialId = "credential-fixture";
const compiled = ts.transpileModule(fs.readFileSync("src/lib/auth.ts", "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

// Exercise the real authorize/JWT/session callbacks with deterministic boundary
// doubles. Crypto and Redis transactions have independent real integration tests.
function fixture({ mfa = false } = {}) {
  const state = {
    user: { id: "owner", email: "owner@example.test", name: "Owner", auth: { sessionVersion: 3 }, security: { twoFactorEnabled: mfa } },
    credential: { id: credentialId, userId: "owner", origin },
    ticket: { userId: "owner", credentialId, origin, authVersion: 3 },
    enabled: true, factorValid: false, factorCalls: 0, ticketCalls: 0,
    rateAllowed: true, onFactor: undefined,
  };
  const mock = {
    "@next-auth/upstash-redis-adapter": { UpstashRedisAdapter: () => ({}) },
    "next-auth/providers/credentials": config => config,
    "next-auth/providers/google": config => config,
    "bcryptjs": { compare: async () => false },
    "./db": { db: {
      set: async () => "OK",
      sadd: async () => 1,
      get: async key => key === "user:owner" ? state.user : null,
    }},
    "@/helpers/redis": { fetchRedis: async (op, key) => op === "get" && key === "user:owner" ? state.user : null },
    "@/lib/superadmin": { isSuperAdminEmail: () => false },
    "@/lib/ratelimit": { rateLimit: async () => ({ success: state.rateAllowed }) },
    "@/lib/totp": { verifyUserSecondFactor: async () => {
      state.factorCalls++;
      state.onFactor?.();
      return state.factorValid;
    }},
    "@/lib/migrate-legacy-mfa": { migrateLegacyMfa: async () => false },
    "@/lib/passkey-policy": { passkeyPolicy: () => {
      if (!state.enabled) throw Error("disabled");
      return { origin };
    }},
    "@/lib/passkey-store": {
      consumePasskeyTicket: async (token, expectedOrigin) => {
        state.ticketCalls++;
        if (token !== ticketId || expectedOrigin !== origin) return null;
        const value = state.ticket;
        state.ticket = null;
        return value;
      },
      getPasskey: async id => id === credentialId ? state.credential : null,
    },
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)(
    name => Object.hasOwn(mock, name) ? mock[name] : require(name), mod, mod.exports
  );
  const { providers, callbacks } = mod.exports.authOptions;
  const authorize = (ticket = ticketId, requestOrigin = origin) =>
    providers[0].authorize({ loginMethod: "passkey", passkeyTicket: ticket }, { headers: { origin: requestOrigin } });
  const jwt = (args = {}) => callbacks.jwt({ token: {}, ...args });
  const session = token => callbacks.session({ token, session: { user: {}, expires: new Date(Date.now() + 60000).toISOString() } });
  return { state, authorize, jwt, session };
}

test("passkey callbacks create a full session only for a valid consumed ticket when MFA is disabled", async () => {
  const f = fixture();
  const user = await f.authorize();
  const token = await f.jwt({ user });
  const session = await f.session(token);
  assert.equal(session.user.id, "owner");
  assert.equal(session.user.mfaPending, false);
  assert.equal(session.user.passkeyProof, undefined);
  assert.equal(session.user.pendingPasskeyId, undefined);
  await assert.rejects(f.authorize());
});

test("passkey authorize rejects disabled policy, wrong origin, forged ticket, rate limit and stale account", async () => {
  const disabled = fixture();
  disabled.state.enabled = false;
  await assert.rejects(disabled.authorize());
  const crossOrigin = fixture();
  await assert.rejects(crossOrigin.authorize(ticketId, "https://other.example.test"));
  assert.equal(crossOrigin.state.ticketCalls, 0);
  const forged = fixture();
  await assert.rejects(forged.authorize("b".repeat(64)));
  const limited = fixture();
  limited.state.rateAllowed = false;
  await assert.rejects(limited.authorize());
  assert.equal(limited.state.ticketCalls, 0);
  for (const change of [
    state => { state.user.auth.sessionVersion++; },
    state => { state.user.suspendedAt = Date.now(); },
    state => { state.user = null; },
  ]) {
    const f = fixture();
    change(f.state);
    await assert.rejects(f.authorize());
  }
});

test("a consumed ticket cannot establish a session if the passkey is revoked or account version changes before JWT creation", async () => {
  for (const change of [
    state => { state.credential = null; },
    state => { state.credential.userId = "other"; },
    state => { state.credential.origin = "https://other.example.test"; },
    state => { state.user.auth.sessionVersion++; },
    state => { state.enabled = false; },
  ]) {
    const f = fixture();
    const user = await f.authorize();
    change(f.state);
    const token = await f.jwt({ user });
    assert.equal(token.id, "");
    assert.equal((await f.session(token)).user.id, "");
  }
});

test("passkey login with MFA remains restricted until a valid second factor", async () => {
  const f = fixture({ mfa: true });
  const pending = await f.jwt({ user: await f.authorize() });
  assert.equal(pending.id, "");
  assert.equal(pending.mfaPending, true);
  const restricted = await f.session(pending);
  assert.equal(restricted.user.id, "");
  assert.equal(restricted.user.isSuperAdmin, false);
  assert.equal(restricted.user.pendingPasskeyId, undefined);
  const forgedUpdate = await f.jwt({ token: pending, trigger: "update", session: { id: "owner", mfaPending: false, pendingPasskeyId: null } });
  assert.equal(forgedUpdate.id, "");
  assert.equal(f.state.factorCalls, 0);
  const rejected = await f.jwt({ token: forgedUpdate, trigger: "update", session: { mfaCode: "000000" } });
  assert.equal(rejected.id, "");
  assert.equal(rejected.mfaPending, true);
  f.state.factorValid = true;
  const completed = await f.jwt({ token: rejected, trigger: "update", session: { mfaCode: "123456" } });
  assert.equal(completed.id, "owner");
  assert.equal(completed.mfaPending, false);
  assert.equal(completed.pendingPasskeyId, undefined);
  assert.equal((await f.session(completed)).user.id, "owner");
});

test("revocation before or during second-factor verification prevents completing passkey login", async () => {
  for (const duringFactor of [false, true]) {
    const f = fixture({ mfa: true });
    const pending = await f.jwt({ user: await f.authorize() });
    f.state.factorValid = true;
    if (duringFactor) f.state.onFactor = () => { f.state.credential = null; };
    else f.state.credential = null;
    const denied = await f.jwt({ token: pending, trigger: "update", session: { mfaCode: "123456" } });
    assert.equal(denied.id, "");
    assert.equal(denied.mfaPending, false);
    assert.equal(f.state.factorCalls, duringFactor ? 1 : 0);
    assert.equal((await f.session(denied)).user.id, "");
  }
});
