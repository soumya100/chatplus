const test = require("node:test");
const assert = require("node:assert/strict");
const { totpAt, invalidTotp, freshTotp } = require("../scripts/staging-passkey-totp.cjs");
const secret = ["GEZD", "GNBV", "GY3T", "QOJQ", "GEZD", "GNBV", "GY3T", "QOJQ"].join("");
test("staging TOTP helper matches RFC 6238 SHA1 vector and rejects invalid secret", () => {
  assert.equal(totpAt(secret, 1), "287082");
  assert.throws(() => totpAt("not a key", 1));
});
test("staging invalid code cannot match current nearby TOTP counters", () => {
  const now = 300000;
  const invalid = invalidTotp(secret, now);
  for (let counter = 8; counter <= 12; counter++) assert.notEqual(invalid, totpAt(secret, counter));
});
test("staging TOTP helper avoids reused counters and step boundaries", async () => {
  let time = 59400;
  const next = await freshTotp(secret, 1, () => time, async ms => { time += ms; });
  assert.equal(next.counter, 2);
  assert.equal(next.code, totpAt(secret, 2));
  assert.ok(time % 30000 >= 2000);
});
