// Staging-only RFC 6238 fixture generator. Never log the secret or a code.
const { createHmac } = require("node:crypto");
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function decodeBase32(secret) {
  const value = String(secret || "").trim().toUpperCase().replace(/=+$/, "");
  if (!/^[A-Z2-7]{16,128}$/.test(value)) throw Error("Invalid staging authenticator secret");
  let bits = 0, buffer = 0;
  const bytes = [];
  for (const char of value) {
    buffer = (buffer << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 255);
    }
  }
  return Buffer.from(bytes);
}
function totpAt(secret, counter) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", decodeBase32(secret)).update(message).digest();
  return String((digest.readUInt32BE(digest[19] & 15) & 0x7fffffff) % 1000000).padStart(6, "0");
}
function invalidTotp(secret, now = Date.now()) {
  const counter = Math.floor(now / 30000);
  const valid = new Set([-2, -1, 0, 1, 2].map(delta => totpAt(secret, counter + delta)));
  for (let candidate = 0; candidate < 1000000; candidate++) {
    const code = String(candidate).padStart(6, "0");
    if (!valid.has(code)) return code;
  }
  throw Error("Unable to generate invalid staging test code");
}
async function freshTotp(secret, lastCounter = -1, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  const deadline = now() + 70000;
  while (now() < deadline) {
    const time = now();
    const counter = Math.floor(time / 30000);
    // Avoid using a code near a step boundary or reusing a previous accepted step.
    if (counter > lastCounter && time % 30000 >= 2000 && time % 30000 < 25000) {
      return { counter, code: totpAt(secret, counter) };
    }
    await sleep(500);
  }
  throw Error("No fresh staging authenticator time step");
}
module.exports = { totpAt, invalidTotp, freshTotp };
