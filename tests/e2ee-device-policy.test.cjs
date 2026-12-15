const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const { generateKeyPairSync, sign } = require("node:crypto");
const compiled = ts.transpileModule(fs.readFileSync("src/lib/e2ee/device-policy.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = { exports: {} };
new Function("require", "module", "exports", compiled)(require, mod, mod.exports);
const { devicePublicSchema, deviceRequestSchema, recentDeviceSession, registrationStatement, verifyDeviceRegistration, deviceRegistryOrigin } = mod.exports;
const unpadded = bytes => Buffer.from(bytes).toString("base64").replace(/=+$/, "");

test("device proof binds account, origin, session, challenge and public keys", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const device = { deviceId: "fixture-device", name: "Fixture", ed25519: unpadded(Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url")), curve25519: unpadded(Buffer.alloc(32, 5)) };
  const challenge = { userId: "fixture", authVersion: 2, origin: "https://fixture.example", challengeId: "a".repeat(64), device, expiresAt: Date.now()+120000 };
  assert.ok(devicePublicSchema.safeParse(device).success);
  const signature = unpadded(sign(null, Buffer.from(registrationStatement(challenge)), privateKey));
  assert.ok(deviceRequestSchema.safeParse({ action: "register", challengeId: challenge.challengeId, signature }).success);
  assert.equal(verifyDeviceRegistration(challenge, signature), true);
  for (const changed of [{ ...challenge, userId: "other" }, { ...challenge, origin: "https://other.example" }, { ...challenge, authVersion: 3 }, { ...challenge, challengeId: "b".repeat(64) }, { ...challenge, expiresAt: challenge.expiresAt+1 }, { ...challenge, device: { ...device, curve25519: unpadded(Buffer.alloc(32, 6)) } }]) {
    assert.equal(verifyDeviceRegistration(changed, signature), false);
  }
  assert.equal(devicePublicSchema.safeParse({ ...device, privateKey: "forbidden" }).success, false);
  assert.equal(devicePublicSchema.safeParse({ ...device, ed25519: device.ed25519+"=" }).success, false);
});
test("registry mutations require a recent complete versioned session", () => {
  const now = 1000000, user = { id: "fixture", authVersion: 0, authenticatedAt: now - 1 };
  assert.equal(recentDeviceSession(user, now), true);
  for (const changed of [{...user,mfaPending:true},{...user,authVersion:undefined},{...user,authenticatedAt:now-600001},{...user,authenticatedAt:now+1},{...user,id:""}]) assert.equal(recentDeviceSession(changed, now), false);
});
test("device registry is disabled by default and requires a configured secure origin", () => {
  const before = { flag: process.env.E2EE_DEVICE_REGISTRY_ENABLED, url: process.env.NEXTAUTH_URL };
  try {
    delete process.env.E2EE_DEVICE_REGISTRY_ENABLED;
    assert.equal(deviceRegistryOrigin(), null);
    process.env.E2EE_DEVICE_REGISTRY_ENABLED = "true";
    process.env.NEXTAUTH_URL = "http://fixture.example";
    assert.throws(deviceRegistryOrigin);
    process.env.NEXTAUTH_URL = "https://fixture.example";
    assert.equal(deviceRegistryOrigin(), "https://fixture.example");
  } finally {
    if (before.flag === undefined) delete process.env.E2EE_DEVICE_REGISTRY_ENABLED; else process.env.E2EE_DEVICE_REGISTRY_ENABLED = before.flag;
    if (before.url === undefined) delete process.env.NEXTAUTH_URL; else process.env.NEXTAUTH_URL = before.url;
  }
});
