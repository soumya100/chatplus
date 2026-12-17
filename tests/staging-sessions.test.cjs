const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

const roles = ["admin", "member", "outsider", "superadmin"];
const base = "https://chatplus-git-staging-soumya100s-projects.vercel.app";
Object.assign(process.env, {
  GITHUB_REF_NAME: "staging", CHATAPP_STAGING_CONFIRMATION: "staging-only",
  CHATAPP_STAGING_URL: base, CHATAPP_TEST_GROUP_ID: "fixture", CHATAPP_TEST_COMMUNITY_ID: "community",
});
for (const role of roles) {
  process.env["CHATAPP_TEST_" + role.toUpperCase() + "_EMAIL"] = role + "@example.invalid";
  process.env["CHATAPP_TEST_" + role.toUpperCase() + "_PASSWORD"] = randomUUID();
}
const { main } = require("../scripts/staging-validation.cjs");

function mockSessions(t, partial) {
  const attempts = [];
  const verified = [];
  const signedOut = new Set();
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const path = new URL(url).pathname;
    const role = options.headers.cookie?.split("=")[1];
    switch (path) {
      case "/api/auth/providers":
        return Response.json({ credentials: { callbackUrl: base + "/api/auth/callback/credentials" } });
      case "/api/auth/csrf":
        return Response.json({ csrfToken: "fixture" });
      case "/api/auth/callback/credentials": {
        const name = options.body.get("email").split("@")[0];
        return Response.json({}, { headers: { "set-cookie": "fixture=" + name + "; Path=/" } });
      }
      case "/api/auth/session":
        if (signedOut.has(role)) {
          verified.push(role);
          return Response.json({});
        }
        return Response.json({ user: { id: role, mfaPending: partial && role === "member" } });
      case "/api/auth/signout":
        attempts.push(role);
        assert.equal(options.body.get("json"), "true");
        if (!partial && role === "admin") return new Response(null, { status: 500 });
        signedOut.add(role);
        return Response.json({});
      default:
        throw new Error("fixture directory unavailable");
    }
  });
  return { attempts, verified };
}

test("staging cleanup includes a partial session when MFA interrupts login", async t => {
  const { attempts, verified } = mockSessions(t, true);
  await assert.rejects(main(), /member: credentials sign-in did not establish a session/);
  assert.deepEqual(attempts.sort(), ["admin", "member"]);
  assert.deepEqual(verified.sort(), ["admin", "member"]);
});

test("one logout error preserves the validation failure and other logout checks", async t => {
  const { attempts, verified } = mockSessions(t, false);
  await assert.rejects(main(), /fixture directory unavailable/);
  assert.deepEqual(attempts.sort(), [...roles].sort());
  assert.deepEqual(verified.sort(), ["member", "outsider", "superadmin"]);
});

test("duplicate staging roles stop before any credentials are sent", async t => {
  const previous = process.env.CHATAPP_TEST_MEMBER_EMAIL;
  const network = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected request"); });
  try {
    process.env.CHATAPP_TEST_MEMBER_EMAIL = process.env.CHATAPP_TEST_ADMIN_EMAIL.toUpperCase();
    await assert.rejects(main(), /different account/);
    assert.equal(network.mock.callCount(), 0);
  } finally {
    process.env.CHATAPP_TEST_MEMBER_EMAIL = previous;
  }
});
