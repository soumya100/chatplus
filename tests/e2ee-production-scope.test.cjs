const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const ts = require("typescript")

const origin = "https://chatplus-delta.vercel.app"
const revision = "c".repeat(40)
function fixture() {
  const env = {
    NEXTAUTH_URL: origin, VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main",
    VERCEL_GIT_COMMIT_SHA: revision, E2EE_DIRECT_REVIEWED_SHA: revision,
    E2EE_PRODUCTION_DIRECT_PAIR: "alice,bob",
  }
  for (const name of ["DEVICE_REGISTRY", "KEY_DISTRIBUTION", "DEVICE_EVENTS", "EXPERIMENTAL_MESSAGES",
    "CONSENT", "DIRECT_CIPHERTEXT_PILOT", "SAS", "PRODUCTION_DIRECT"]) env["E2EE_" + name + "_ENABLED"] = "true"
  const state = { env, actor: "alice", devices: [], calls: [], reserved: false }
  // Mock session and storage only. Execute the actual policy and route handlers.
  const modules = {
    "next-auth": { getServerSession: async () => ({ user: { id: state.actor, authVersion: 1 } }) },
    "@/lib/auth": { authOptions: {} },
    "@/lib/ratelimit": { rateLimit: async () => ({ success: true }) },
    "@/lib/db": { db: { exists: async () => state.reserved } },
    "@/lib/chat-access": { hasCurrentChatAccess: async () => true },
    "@/lib/e2ee/conversation-policy": { conversationPolicyKey: id => id },
    "@/lib/e2ee/message-store": { getDirectEncryptedRoomContext: async () => ({ activationId: "a".repeat(32) }) },
    "@/lib/e2ee/device-policy": {
      deviceRegistryOrigin: () => origin, recentDeviceSession: () => true, deviceRequestSchema: { parse: x => x },
    },
    "@/lib/e2ee/device-store": {
      listRegisteredDevices: async () => state.devices,
      issueDeviceChallenge: async () => { state.calls.push("challenge"); return {} },
      registerDevice: async () => { state.calls.push("register"); return 1 },
      revokeDevice: async () => { state.calls.push("revoke"); return true },
    },
    "@/lib/e2ee/consent-contract": { consentRequestSchema: { parse: x => x } },
    "@/lib/e2ee/consent-store": { processConsent: async (_o, _a, _v, body) => {
      state.calls.push(body.action)
      return { status: 1, body: {} }
    } },
  }
  function load(path) {
    const code = ts.transpileModule(fs.readFileSync(path, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText
    const exports = {}
    new Function("require", "exports", "process", code)(name => {
      assert.ok(Object.hasOwn(modules, name), "Missing fixture for " + name)
      return modules[name]
    }, exports, { env })
    return exports
  }
  state.policy = modules["@/lib/e2ee/staging-cutover-policy"] = load("src/lib/e2ee/staging-cutover-policy.ts")
  modules.zod = require("zod")
  modules["./message-contract"] = load("src/lib/e2ee/message-contract.ts")
  modules["@/lib/e2ee/direct-message-contract"] = load("src/lib/e2ee/direct-message-contract.ts")
  modules["@/lib/e2ee/wakeup-contract"] = load("src/lib/e2ee/wakeup-contract.ts")
  modules["@/lib/e2ee/message-store"].processDirectEncryptedMessage = async (actor, version, domain, request) => {
    state.calls.push([actor, version, domain, request.action])
    return {status: 1, body: {events: [], nextAfter: 0, hasMore: false}}
  }
  const routes = {}
  for (const name of ["conversation-status", "devices", "consent", "direct-messages"]) routes[name] = load("src/app/api/e2ee/" + name + "/route.ts")
  state.history = () => routes["direct-messages"].POST(new Request(origin + "/api/e2ee/direct-messages", {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({
      action: "history", deviceId: "alice-device", peerAccountId: "bob", after: 0,
      roomId: "!chatplus-direct-" + "b".repeat(64) + ":chatplus.invalid", activationId: "a".repeat(32),
      timestamp: Date.now(), nonce: "c".repeat(64), signature: "A".repeat(86),
    }),
  }))
  state.status = async id => (await routes["conversation-status"].GET(new Request(origin + "/api/e2ee/conversation-status?chatId=" + id))).json()
  state.registry = async () => (await routes.devices.GET()).json()
  state.post = async (route, action, peerAccountId) => (await routes[route].POST(new Request(origin + "/api/e2ee/" + route, {
    method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ action, peerAccountId }),
  }))).status
  return state
}

test("production offers setup only for the reviewed pair and never offers the synthetic composer", async () => {
  const s = fixture()
  for (const chatId of ["alice--bob", "bob--alice"]) {
    const result = await s.status(chatId)
    assert.equal(result.directSetupAvailable, true)
    assert.equal(result.experimentAvailable, false)
    assert.equal(result.encryptionActive, false)
  }
  const other = await s.status("alice--other")
  assert.equal(other.directSetupAvailable, undefined)
  assert.equal(other.experimentAvailable, false)
  assert.equal((await s.registry()).testRoomsEnabled, false)
  assert.equal(await s.post("consent", "propose", "other"), 403)
  assert.equal(await s.post("consent", "initialize-friendship", "other"), 403)
  assert.equal(await s.post("consent", "propose", "bob"), 200)
  assert.deepEqual(s.calls, ["propose"])
  s.actor = "bob"
  assert.equal(await s.post("devices", "challenge"), 201)
  s.actor = "other"
  assert.deepEqual(await s.registry(), { enabled: false, devices: [] })
  assert.equal(await s.post("devices", "challenge"), 403)
  assert.equal(await s.post("devices", "register"), 403)
  assert.deepEqual(s.calls, ["propose", "challenge"])
})

test("a changed revision stops pending registrations but preserves reader access, cancellation and revocation", async () => {
  const s = fixture()
  assert.equal(await s.post("devices", "challenge"), 201)
  s.env.VERCEL_GIT_COMMIT_SHA = "d".repeat(40)
  assert.equal(await s.post("devices", "register"), 403)
  assert.equal((await s.status("alice--bob")).directSetupAvailable, undefined)
  s.devices = [{ deviceId: "device-1" }]
  const registry = await s.registry()
  assert.equal(registry.enabled, true)
  assert.equal(registry.enrollmentEnabled, false)
  assert.equal(await s.post("consent", "cancel", "bob"), 200)
  s.reserved = true
  delete s.env.E2EE_PRODUCTION_DIRECT_PAIR
  s.env.E2EE_PRODUCTION_DIRECT_ENABLED = "false"
  const active = await s.status("alice--bob")
  assert.equal(active.mode, "reserved")
  assert.equal(active.encryptionActive, true)
  assert.equal(active.directSetupAvailable, undefined)
  assert.equal(await s.post("devices", "revoke"), 200)
  assert.deepEqual(s.calls, ["challenge", "cancel", "revoke"])
})

test("production aliases and incomplete settings fail closed while isolated previews retain test enrollment", () => {
  const { env, policy } = fixture()
  for (const pair of [undefined, "alice", "alice,alice", "alice,bob,eve", "alice,*", "alice,group"]) {
    assert.equal(policy.canEnrollDevice(origin, "alice", { ...env, E2EE_PRODUCTION_DIRECT_PAIR: pair }), false)
  }
  assert.equal(policy.canEnrollDevice("https://other.example", "alice", env), false)
  assert.equal(policy.canEnrollDevice(origin, "alice", {}), false)
  assert.equal(policy.canEnrollDevice("https://staging.example", "tester", { VERCEL_ENV: "preview" }), true)
})

test("closing enrollment preserves the authenticated history route only while reader services are enabled", async () => {
  const s = fixture()
  s.devices = [{deviceId: "alice-device"}]
  s.reserved = true
  s.env.E2EE_PRODUCTION_DIRECT_ENABLED = "false"
  delete s.env.E2EE_DIRECT_REVIEWED_SHA
  assert.equal(await s.post("devices", "challenge"), 403)
  const result = await s.history()
  assert.equal(result.status, 200)
  assert.deepEqual(await result.json(), {events: [], nextAfter: 0, hasMore: false})
  s.env.E2EE_DIRECT_CIPHERTEXT_PILOT_ENABLED = "false"
  assert.equal((await s.history()).status, 403)
  assert.equal((await s.status("bob--alice")).mode, "reserved")
  assert.deepEqual(s.calls, [["alice", 1, origin, "history"]])
})
