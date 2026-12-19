const { test } = require("node:test");
const assert = require("node:assert/strict");
const { failureLocation } = require("../scripts/staging-check-failure.cjs");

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
