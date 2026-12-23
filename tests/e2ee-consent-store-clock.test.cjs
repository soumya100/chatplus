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

test("only explicit staging cutover can create a permanent latch, never delete or expire it", () => {
  assert.match(script[1], /activationAllowed=false,encryptionActive=false/);
  assert.match(script[1], /action=="commit-staging-pilot" and not stagingPilot/);
  assert.equal((script[1].match(/redis\.call\("SET",KEYS\[9\],policy,"NX"\)/g)||[]).length,1);
  assert.doesNotMatch(script[1], /redis\.call\("(?:DEL|EXPIRE|PEXPIRE)",KEYS\[9\]/);
});

test("signed consent freshness is checked before replay nonce consumption", () => {
  assert.ok(script);
  const lua = script[1];
  const freshness = 'if not signedAt or signedAt~=math.floor(signedAt) or math.abs(now-signedAt)>60000 then return {0,"{}"} end';
  const nonce = 'redis.call("SET",KEYS[7],"1","EX",180,"NX")';
  assert.ok(lua.includes("local signedAt=tonumber(ARGV[8])"));
  assert.ok(lua.includes(freshness));
  assert.ok(lua.indexOf(nonce)>lua.indexOf(freshness));
  assert.ok(source.includes("request.action,String(request.timestamp),"));
});


test("consent rejects stale friendship proofs before nonce use and state invalidation",()=>{
  const lua=script[1];
  const gate='if generation~=ARGV[14] then return {0,"{}"} end';
  assert.ok(lua.includes(gate));
  assert.ok(lua.indexOf(gate)<lua.indexOf('redis.call("SET",KEYS[7]'));
  assert.ok(lua.indexOf(gate)<lua.indexOf('redis.call("DEL",KEYS[8])'));
  assert.match(lua,/current\.protocolVersion~=2/);
});
