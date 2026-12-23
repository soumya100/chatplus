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
    const altered = Buffer.from(ciphertext, "base64url");
    altered[0] ^= 1;
    assert.throws(() => decryptTotpSecret([iv, tag, altered.toString("base64url")].join(".")));
    const shortTag = Buffer.from(tag, "base64url").subarray(0, 12).toString("base64url");
    assert.throws(() => decryptTotpSecret([iv, shortTag, ciphertext].join(".")));
    assert.throws(() => decryptTotpSecret(encrypted + "="));
    assert.throws(() => decryptTotpSecret(encrypted + ".extra"));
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

function loadMigrationModule(relative, mocks = {}) {
  const filename = path.join(root, relative);
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  const saved = Module._load;
  Module._load = function(request, parent, isMain) {
    if (Object.hasOwn(mocks, request)) return mocks[request];
    return saved.call(this, request, parent, isMain);
  };
  try {
    instance._compile(ts.transpile(fs.readFileSync(filename, "utf8"), {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS
    }), filename);
    return instance.exports;
  } finally { Module._load = saved; }
}

test("legacy MFA migration re-encrypts the original secret and binds the account revision", async () => {
  const oldKey = process.env.AUTH_ENCRYPTION_KEY;
  const newKey = process.env.CHATPLUS_TOTP_ENCRYPTION_KEY;
  process.env.AUTH_ENCRYPTION_KEY = "b".repeat(64);
  process.env.CHATPLUS_TOTP_ENCRYPTION_KEY = "c".repeat(64);
  try {
    const legacy = loadMigrationModule("src/lib/authenticator.ts");
    const transactions = [];
    let result = 1;
    const { migrateLegacyMfa } = loadMigrationModule("src/lib/migrate-legacy-mfa.ts", {
      "@/lib/authenticator": legacy,
      "@/lib/totp": loaded.exports,
      "@/lib/db": { db: { eval: async (...args) => { transactions.push(args); return result; } } }
    });
    const encryptedSecret = legacy.encryptTotpSecret(RFC_TOTP_SECRET);
    const user = { id: "u1", auth: { sessionVersion: 4, totp: { enabled: true, encryptedSecret } } };
    assert.equal(await migrateLegacyMfa("u1", user), true);
    const [, keys, args] = transactions[0];
    assert.deepEqual(keys, ["user:u1", "auth:totp:recovery:u1"]);
    assert.deepEqual(args.slice(0, 3), ["u1", encryptedSecret, "4"]);
    assert.equal(decryptTotpSecret(args[3]), RFC_TOTP_SECRET);
    assert.notEqual(args[3], encryptedSecret);
    assert.equal(Number(args[5]), Math.floor(Number(args[4]) / 30000) + 1);
    result = 0;
    assert.equal(await migrateLegacyMfa("u1", user), false);
    result = -1;
    assert.equal(await migrateLegacyMfa("u1", user), false);
    const before = transactions.length;
    assert.equal(await migrateLegacyMfa("other", user), false);
    assert.equal(await migrateLegacyMfa("u1", { ...user, suspendedAt: 1 }), false);
    assert.equal(await migrateLegacyMfa("u1", { ...user, security: { twoFactorEnabled: true } }), false);
    process.env.AUTH_ENCRYPTION_KEY = "d".repeat(64);
    await assert.rejects(migrateLegacyMfa("u1", user));
    assert.equal(transactions.length, before);
  } finally {
    if (oldKey === undefined) delete process.env.AUTH_ENCRYPTION_KEY;
    else process.env.AUTH_ENCRYPTION_KEY = oldKey;
    if (newKey === undefined) delete process.env.CHATPLUS_TOTP_ENCRYPTION_KEY;
    else process.env.CHATPLUS_TOTP_ENCRYPTION_KEY = newKey;
  }
});
