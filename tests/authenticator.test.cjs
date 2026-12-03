const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const ts = require("typescript");

const root = path.resolve(__dirname, "..");
const sourcePath = path.join(root, "src/lib/totp.ts");
const source = fs.readFileSync(sourcePath, "utf8");
const compiled = ts.transpile(source, {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.CommonJS,
  esModuleInterop: true,
});
const loaded = new Module(sourcePath, module);
loaded.filename = sourcePath;
loaded.paths = Module._nodeModulePaths(path.dirname(sourcePath));
const calls = [];
let evalResult = 0;
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === "@/lib/db") return { db: { eval: async (...args) => { calls.push(args); return evalResult; } } };
  return originalLoad.call(this, request, parent, isMain);
};
try {
  loaded._compile(compiled, sourcePath);
} finally {
  Module._load = originalLoad;
}
const { createTotpUri, decryptTotpSecret, encryptTotpSecret, generateRecoveryCodes, generateTotpSecret, getMatchingTotpCounter, hashRecoveryCode, verifyTotp, verifyUserSecondFactor } = loaded.exports;
const RFC_TOTP_SECRET = ["GEZD", "GNBV", "GY3T", "QOJQ", "GEZD", "GNBV", "GY3T", "QOJQ"].join("");

test("TOTP verification matches the RFC 6238 SHA-1 six-digit test vector", () => {
  const secret = RFC_TOTP_SECRET;
  assert.equal(verifyTotp(secret, "287082", 59_000), true);
  assert.equal(getMatchingTotpCounter(secret, "287082", 59_000), 1);
  assert.equal(verifyTotp(secret, "287083", 59_000), false);
  assert.equal(verifyTotp(secret, "12345", 59_000), false);
});

test("TOTP secrets are generated with sufficient entropy and produce authenticator URIs", () => {
  const secret = generateTotpSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/);
  const uri = createTotpUri(secret, "person@example.com");
  assert.match(uri, /^otpauth:\/\/totp\/Chat%2B%3Aperson%40example\.com\?/);
  assert.match(uri, /issuer=Chat%2B/);
  assert.match(uri, /period=30/);
});

test("TOTP secrets are authenticated-encrypted and fail closed after tampering", () => {
  const previous = process.env.CHATPLUS_TOTP_ENCRYPTION_KEY;
  process.env.CHATPLUS_TOTP_ENCRYPTION_KEY = "a".repeat(64);
  try {
    const encrypted = encryptTotpSecret(RFC_TOTP_SECRET);
    assert.equal(decryptTotpSecret(encrypted), RFC_TOTP_SECRET);
    const [iv, tag, ciphertext] = encrypted.split(".");
    const altered = ciphertext.slice(0, -2) + (ciphertext.endsWith("AA") ? "AB" : "AA");
    assert.throws(() => decryptTotpSecret([iv, tag, altered].join(".")));
  } finally {
    if (previous === undefined) delete process.env.CHATPLUS_TOTP_ENCRYPTION_KEY;
    else process.env.CHATPLUS_TOTP_ENCRYPTION_KEY = previous;
  }
});

test("recovery codes are random, formatted, and stored as hashes only", () => {
  const codes = generateRecoveryCodes();
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  for (const code of codes) {
    assert.match(code, /^[A-F0-9]{4}(?:-[A-F0-9]{4}){3}$/);
    assert.match(hashRecoveryCode(code), /^[a-f0-9]{64}$/);
    assert.equal(hashRecoveryCode(code), hashRecoveryCode(code.toLowerCase()));
  }
});

test("MFA rejects invalid identity, suspended accounts and malformed challenges before Redis", async () => {
  const user = { id: "u1", security: { twoFactorEnabled: true, totpSecretEncrypted: "fixture" } };
  calls.length = 0;
  assert.equal(await verifyUserSecondFactor("other", user, "ABCD-1234-ABCD-1234"), false);
  assert.equal(await verifyUserSecondFactor("u1", { ...user, suspendedAt: 1 }, "ABCD-1234-ABCD-1234"), false);
  assert.equal(await verifyUserSecondFactor("u1", user, "ABCD-1234-ABCD-1234", "invalid"), false);
  assert.equal(await verifyUserSecondFactor("u1", user, "ABCD-1234-ABCD-1234", "a".repeat(64), true), false);
  assert.equal(await verifyUserSecondFactor("u1", user, "ABCD1234-ABCD1234"), false);
  assert.equal(calls.length, 0);
});

test("recovery verification binds challenge, account, secret, version and both hash formats", async () => {
  const user = { id: "u1", auth: { sessionVersion: 7 }, security: { twoFactorEnabled: true, totpSecretEncrypted: "fixture" } };
  const code = "ABCD-1234-ABCD-1234";
  const challenge = "a".repeat(64);
  calls.length = 0;
  evalResult = 1;
  try {
    assert.equal(await verifyUserSecondFactor("u1", user, code, challenge), true);
    assert.equal(await verifyUserSecondFactor("u1", user, code.replaceAll("-", ""), challenge), true);
    const expectedLegacy = require("node:crypto").createHash("sha256").update("u1:abcd1234abcd1234:" + (process.env.NEXTAUTH_SECRET || "")).digest("hex");
    for (const [, keys, args] of calls) {
      assert.deepEqual(keys, ["user:u1", "auth:mfa:challenge:" + challenge]);
      assert.deepEqual(args, [hashRecoveryCode(code), "fixture", "7", "u1", expectedLegacy, "verify"]);
    }
    evalResult = 0;
    assert.equal(await verifyUserSecondFactor("u1", user, code, challenge), false);
    evalResult = 1;
    assert.equal(await verifyUserSecondFactor("u1", user, code, undefined, true), true);
    assert.deepEqual(calls.at(-1)[1], ["user:u1"]);
    assert.equal(calls.at(-1)[2][5], "disable");
  } finally { evalResult = 0; }
});
