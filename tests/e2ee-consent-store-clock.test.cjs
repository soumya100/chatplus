const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

// Guard the Redis Lua consent security boundary against relying on caller time.
// A manipulated or delayed client clock must not extend consent or bypass the
// legacy-upload token high-water mark.
const source = fs.readFileSync("src/lib/e2ee/consent-store.ts", "utf8");
const script = source.match(/const consentAtomic = `([\s\S]*?)`/);

test("consent script measures expiry using Redis TIME", () => {
  assert.ok(script, "consent Lua script exists");
  assert.match(script[1], /local clock=redis\.call\("TIME"\)/);
  assert.match(script[1], /local now=tonumber\(clock\[1\]\)\*1000\+math\.floor\(tonumber\(clock\[2\]\)\/1000\)/);
  assert.doesNotMatch(script[1], /local now=tonumber\(ARGV\[8\]\)/);
  assert.match(script[1], /tonumber\(current\.expiresAt\)<=now/);
  assert.match(script[1], /deadline<=now/);
});

test("consent activation remains disabled until security gates are implemented", () => {
  assert.match(script[1], /activationAllowed=false,encryptionActive=false/);
  assert.doesNotMatch(script[1], /redis\.call\("SET",KEYS\[9\]/);
});
