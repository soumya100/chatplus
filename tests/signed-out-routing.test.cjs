const test = require("node:test");
const assert = require("node:assert/strict");
const { checkSignedOutRouting } = require("../scripts/smoke-test.cjs");

const base = "https://preview.example.test";
const callback = base + "/api/auth/callback/credentials";
function fixture({ location = "/login", callbackUrl = callback, session = {}, friends = 401, status = 200 } = {}) {
  const routes = new Map([
    ["/dashboard", new Response(null, { status: 307, headers: { location } })],
    ["/api/auth/providers", Response.json({ credentials: { callbackUrl } }, { status })],
    ["/api/auth/session", Response.json(session)],
    ["/api/friends/list", new Response(null, { status: friends })],
  ]);
  return async (url, options) => {
    assert.deepEqual(options, { redirect: "manual" });
    const target = new URL(url);
    assert.equal(target.origin, base);
    assert.ok(routes.has(target.pathname));
    return routes.get(target.pathname);
  };
}

test("read-only smoke accepts local login and signed-out access controls", async () => {
  await checkSignedOutRouting(base, fixture());
  await checkSignedOutRouting(base, fixture({ location: base + "/login?from=dashboard" }));
});

for (const [name, options, reason] of [
  ["external login", { location: "//other.example.test/login" }, /local login/],
  ["misleading login path", { location: "/error?next=/login" }, /local login/],
  ["cross-environment callback", { callbackUrl: callback.replace("preview", "prod") }, /callback/],
  ["wrong callback path", { callbackUrl: callback + "/extra" }, /callback/],
  ["missing callback", { callbackUrl: null }, /callback/],
  ["protected provider endpoint", { status: 403 }, /Provider discovery/],
  ["unexpected session", { session: { user: { id: "fixture" } } }, /empty signed-out/],
  ["malformed session", { session: [] }, /empty signed-out/],
  ["public friend list", { friends: 200 }, /authentication/],
]) {
  test("read-only smoke rejects " + name, async () => {
    await assert.rejects(checkSignedOutRouting(base, fixture(options)), reason);
  });
}
