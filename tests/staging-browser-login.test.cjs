const { test } = require("node:test");
const assert = require("node:assert/strict");
const { signInFixture, matchesResponse } = require("../scripts/staging-browser-login.cjs");
const base = "https://staging.example.invalid";
function fixture(options = {}) {
  const calls = [], reports = [], frame = {};
  const input = (name) => ({
    value: "",
    async fill(value) { calls.push("fill:" + name); this.value = value; },
    async inputValue() { return this.value; },
  });
  const emailField = input("email"), passwordField = input("password");
  const response = (path, method, status, body, requestFrame = frame) => ({
    url: () => base + path,
    request: () => ({ method: () => method, frame: () => requestFrame }),
    status: () => status,
    json: async () => { calls.push("json:" + path); return body; },
  });
  const initial = response("/api/auth/session", "GET", 200, options.initial || {});
  const callback = response("/api/auth/callback/credentials", "POST", options.status ?? 200,
    options.callback || {url:base + "/login"});
  const page = {
    mainFrame: () => frame,
    async waitForResponse(predicate) {
      calls.push("subscribe");
      return [initial, callback].find(predicate) || assert.fail("No matching response");
    },
    async goto(url) { calls.push("goto"); assert.equal(url, base + "/login"); },
    url: () => options.url || base + "/login",
    locator: selector => selector === "#login-email" ? emailField : passwordField,
    getByRole: () => ({click:async () => { calls.push("click"); }}),
    async waitForURL(predicate) {
      calls.push("dashboard"); assert.ok(predicate(new URL(base+"/dashboard")));
      assert.ok(!predicate(new URL(base+"/dashboard-evil")));
      assert.ok(!predicate(new URL("https://other.example/dashboard")));
    },
  };
  const context = {request:{get: async (url, requestOptions) => {
    calls.push("session"); assert.equal(url,base+"/api/auth/session");
    assert.equal(requestOptions.maxRedirects,0);
    return response("/api/auth/session","GET",200,options.session || {user:{id:"managed-id",mfaPending:false}});
  }}};
  const run = () => signInFixture(page, context, { base, role:"OUTSIDER", email:"qa@example.invalid",
    password:"private-test-password", expectedId:"managed-id" }, (...args) => reports.push(args));
  return { page, context, run, calls, reports, response };
}

test("waits for hydration and callback before accepting the verified browser session", async () => {
  const state = fixture();
  const account = await state.run();
  assert.equal(account.id,"managed-id");
  assert.equal(account.context,state.context);
  assert.deepEqual(state.calls,[
    "subscribe","goto","json:/api/auth/session","fill:email","fill:password",
    "subscribe","click","json:/api/auth/callback/credentials","dashboard","session","json:/api/auth/session"
  ]);
  assert.deepEqual(state.reports,[]);
});
test("only matches the expected main-frame origin, path and HTTP method", () => {
  const {page,response}=fixture();
  const endpoint=base+"/api/auth/session";
  assert.ok(matchesResponse(response("/api/auth/session","GET",200,{}),page,endpoint,"GET"));
  assert.ok(!matchesResponse(response("/api/auth/session","POST",200,{}),page,endpoint,"GET"));
  assert.ok(!matchesResponse(response("/api/auth/session","GET",200,{},{}),page,endpoint,"GET"));
  assert.ok(!matchesResponse({...response("/api/auth/session","GET",200,{}),url:()=>"https://other.example/api/auth/session"},page,endpoint,"GET"));
});
for (const [name,options,phase] of [
  ["stale initial session",{initial:{user:{id:"private-existing-id"}}},"hydrate"],
  ["cross-origin navigation",{url:"https://other.example/login"},"origin"],
  ["callback HTTP failure",{status:429},"credential-callback"],
  ["callback error redirect",{callback:{url:base+"/login?error=private-value"}},"credential-callback"],
  ["off-origin callback",{callback:{url:"https://other.example/private-value"}},"credential-callback"],
  ["MFA pending",{session:{user:{id:"managed-id",mfaPending:true}}},"session"],
  ["wrong fixture identity",{session:{user:{id:"private-unexpected-id"}}},"session"],
]) test("fails closed: "+name, async () => {
  const state=fixture(options);
  await assert.rejects(state.run);
  assert.equal(state.reports.length,1);
  assert.deepEqual(state.reports[0].slice(0,3),["Staging E2EE fixture sign-in failed","OUTSIDER",phase]);
  assert.ok(!JSON.stringify(state.reports).includes("private-"));
  if (phase==="origin" || phase==="hydrate") assert.ok(!state.calls.includes("fill:password"));
  if (phase==="credential-callback") assert.ok(!state.calls.includes("dashboard"));
});
