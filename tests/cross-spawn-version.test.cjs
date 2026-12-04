const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// GHSA-ghv9-86vm-4v8m / CVE-2026-137199 is a command injection on Windows in
// cross-spawn 7.0.x; the 7.x line is fixed in 7.1.0. cross-spawn arrives only
// transitively (eslint, execa), so pin the security floor in the root
// resolutions block and prove the lockfile cannot restore a vulnerable build.
const FIXED_VERSION = [7, 1, 0];

const root = path.resolve(__dirname, "..");
const read = relativePath => fs.readFileSync(path.join(root, relativePath), "utf8");

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(value).trim());
  assert.ok(match, `expected a plain semver version, got ${JSON.stringify(value)}`);
  return match.slice(1).map(Number);
}

function isAtLeast(actual, minimum) {
  for (let index = 0; index < minimum.length; index += 1) {
    if (actual[index] > minimum[index]) return true;
    if (actual[index] < minimum[index]) return false;
  }
  return true;
}

test("cross-spawn is pinned to a release that fixes GHSA-ghv9-86vm-4v8m", () => {
  const packageJson = JSON.parse(read("package.json"));
  const lockfile = read("yarn.lock");

  const resolution = packageJson.resolutions && packageJson.resolutions["cross-spawn"];
  assert.ok(
    resolution,
    "cross-spawn must carry an explicit security-floor resolution so a transitive range cannot reintroduce 7.0.x"
  );
  assert.ok(
    isAtLeast(parseVersion(resolution), FIXED_VERSION),
    `cross-spawn resolution ${resolution} is below the fixed release 7.1.0`
  );

  const lockEntries = [...lockfile.matchAll(/^cross-spawn@[^\n]*:\n  version "([^"]+)"/gm)];
  assert.ok(lockEntries.length > 0, "yarn.lock must still resolve cross-spawn for its transitive dependents");
  for (const [, version] of lockEntries) {
    assert.ok(
      isAtLeast(parseVersion(version), FIXED_VERSION),
      `yarn.lock resolves cross-spawn ${version}, which is affected by GHSA-ghv9-86vm-4v8m; the floor is 7.1.0`
    );
  }

  assert.equal(
    lockfile.includes("cross-spawn-7.0.6.tgz"),
    false,
    "the vulnerable cross-spawn 7.0.6 tarball must not be present"
  );
});
