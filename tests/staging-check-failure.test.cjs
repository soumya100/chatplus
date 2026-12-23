const { test } = require("node:test");
const assert = require("node:assert/strict");
const { failureLocation, safeErrorName, browserErrorSummary } = require("../scripts/staging-check-failure.cjs");

test("staging diagnostics emit only known script locations", () => {
  const error = { stack: [
    "Error: private data in staging-community-e2e.cjs:9:3",
    "    at send (/private/work/scripts/staging-e2ee-messages.cjs:132:14)",
    "    at other (/private/work/scripts/unknown.cjs:8:2)",
    "    at /home/runner/scripts/community-journey.cjs:12:3",
    "    at /home/runner/scripts/community-journey.cjs:12:3?secret=value",
  ].join("\n") };
  assert.deepEqual(failureLocation(error), ["staging-e2ee-messages.cjs:132:14", "community-journey.cjs:12:3"]);
  assert.deepEqual(failureLocation(null), []);
  assert.deepEqual(failureLocation(new Error("private")), []);
});

test("accessibility diagnostics report only allowlisted script frames", () => {
  const error = { stack: [
    "AssertionError: confidential response",
    "    at auditScreens (/runner/scripts/authenticated-accessibility.cjs:73:12)",
    "    at main (/runner/scripts/staging-accessibility.cjs:36:5)",
    "    at /runner/scripts/staging-accessibility.cjs:9:3?secret=value",
  ].join("\n") };
  assert.deepEqual(failureLocation(error), ["authenticated-accessibility.cjs:73:12", "staging-accessibility.cjs:36:5"]);
});
test("browser errors disclose only fixed role, screen and error taxonomy", () => {
  const error = { name: "TypeError", message: "secret token", stack: "private URL" };
  assert.deepEqual(browserErrorSummary("owner", error, "https://staging.example/dashboard/communities?secret=token"), {
    role: "owner", screen: "communities", kind: "TypeError",
  });
  assert.deepEqual(browserErrorSummary("private-user", { name: "secret" }, "https://staging.example/private/user-id"), {
    role: "unknown", screen: "other", kind: "UnknownError",
  });
  assert.deepEqual(browserErrorSummary("moderator", null, "bad-url"), {
    role: "moderator", screen: "other", kind: "UnknownError",
  });
  assert.equal(safeErrorName({name:"AssertionError"}), "AssertionError");
  assert.equal(safeErrorName({name:"private data"}), "UnknownError");
});
