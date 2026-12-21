const assert = require("node:assert/strict");
const test = require("node:test");
const { revokeCreated } = require("../scripts/staging-e2ee-messages.cjs");

const base = "https://staging.example.invalid";
function fixture() {
  const device = { name: "QA E2EE fixture A", deviceId: "fixture1", revokedAt: null };
  const calls = [];
  const response = body => ({ status: () => 200, json: async () => body });
  function account(id) {
    return { id, createdName: device.name, deviceId: device.deviceId, context: {
      close: async () => calls.push("closed"),
      request: {
        get: async () => response({ accountId: id, experimentalMessagesEnabled: true,
          encryptionActive: false, devices: [device] }),
        post: async (url, options) => {
          assert.equal(url, base + "/api/e2ee/devices");
          assert.equal(options.maxRedirects, 0);
          assert.equal(options.headers.origin, base);
          assert.deepEqual(options.data, { action: "revoke", deviceId: "fixture1" });
          calls.push("revoked");
          device.revokedAt = Date.now();
          return response({ success: true });
        }
      }
    }};
  }
  return { original: account("alice"), fresh: account("alice"), calls, device };
}

test("long journey revokes through a new session and retains the original browser", async () => {
  const { original, fresh, calls } = fixture();
  original.context.request.post = original.context.close = () => assert.fail("original session changed");
  original.refreshForRevocation = async () => fresh;
  await revokeCreated(original, base, true);
  original.refreshForRevocation = () => assert.fail("cleanup signed in twice");
  await revokeCreated(original, base);
  assert.deepEqual(calls, ["revoked", "closed"]);
  await assert.rejects(revokeCreated(original, base, true), /Expected an active/);
});

test("wrong reauthenticated identity closes without a write", async () => {
  const { original, fresh, calls } = fixture();
  fresh.id = "bob";
  original.refreshForRevocation = async () => fresh;
  await assert.rejects(revokeCreated(original, base), /different account/);
  assert.deepEqual(calls, ["closed"]);
});

test("failed sign-in never falls back to a stale session", async () => {
  const { original, calls } = fixture();
  original.refreshForRevocation = async () => { throw new Error("login failed"); };
  await assert.rejects(revokeCreated(original, base), /login failed/);
  assert.deepEqual(calls, []);
});

test("local and recent sessions still verify persisted revocation", async () => {
  for (const recent of [true, false]) {
    const { original, calls } = fixture();
    if (recent) original.refreshForRevocation = () => null;
    await revokeCreated(original, base, true);
    assert.deepEqual(calls, ["revoked"]);
  }
});
