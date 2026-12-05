const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const { createHash } = require("node:crypto");
const route = fs.readFileSync("src/app/api/auth/totp/route.ts", "utf8");
const compiled = ts.transpileModule(route, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
test("enrollment binds verification to the latest setup and rejects stale identifiers", async () => {
  const user = { id: "fixture", email: "fixture@example.test", auth: { sessionVersion: 0 } };
  let pending = { encryptedSecret: "encrypted-new-fixture", createdAt: Date.now(), sessionVersion: 0 };
  let checks = 0;
  const mocks = {
    "next-auth": { getServerSession: async () => ({ user: { id: user.id, authenticatedAt: Date.now() } }) },
    "@/lib/auth": { authOptions: {} },
    "@/lib/db": { db: { get: async key => key.endsWith(":pending") ? pending : user, eval: async () => 1 } },
    "@/lib/ratelimit": { rateLimit: async () => ({ success: true }) },
    "@/lib/totp": { decryptTotpSecret: () => "fixture", getMatchingTotpCounter: () => { checks++; return 123; }, generateRecoveryCodes: () => ["fixture-code"], hashRecoveryCode: () => "fixture-hash" },
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)(name => Object.hasOwn(mocks, name) ? mocks[name] : require(name), mod, mod.exports);
  const verify = enrollmentId => mod.exports.POST(new Request("https://fixture.example.test/api/auth/totp", { method: "POST", body: JSON.stringify({ action: "verify", code: "123456", enrollmentId }) }));
  const oldId = createHash("sha256").update("encrypted-old-fixture").digest("hex");
  assert.equal((await verify(oldId)).status, 409);
  assert.equal((await verify(undefined)).status, 409);
  assert.equal(checks, 0);
  const currentId = createHash("sha256").update(pending.encryptedSecret).digest("hex");
  const success = await verify(currentId);
  assert.equal(success.status, 200);
  assert.equal(success.headers.get("cache-control"), "private, no-store");
  assert.equal(checks, 1);
  pending = null;
  assert.equal((await verify(currentId)).status, 410);
});
test("formatted pasted OTP is normalized before enforcing six digits", () => {
  const page = fs.readFileSync("src/app/(dashboard)/dashboard/security/page.tsx", "utf8");
  const input = page.match(/<input id="verify-totp-code"[^\n]+/)[0];
  assert.doesNotMatch(input, /maxLength/);
  assert.match(input, /replace\(\/\\D\/g, ""\)\.slice\(0, 6\)/);
  assert.equal("123 456".replace(/\D/g, "").slice(0, 6), "123456");
});
