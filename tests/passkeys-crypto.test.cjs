const test = require("node:test");
const assert = require("node:assert/strict");
const { generateKeyPairSync, createHash, randomBytes, sign } = require("node:crypto");
const { verifyAuthenticationResponse } = require("@simplewebauthn/server");

const origin = "https://chat.example.test";
const rpID = "chat.example.test";
const sha256 = bytes => createHash("sha256").update(bytes).digest();
const b64 = bytes => Buffer.from(bytes).toString("base64url");

// COSE EC2 / ES256 public key: canonical CBOR map of kty, alg, crv, x, y.
function cosePublicKey(publicKey) {
  const jwk = publicKey.export({ format: "jwk" });
  return Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from([0x22, 0x58, 0x20]),
    Buffer.from(jwk.y, "base64url")
  ]);
}

function fixture({ clientOrigin = origin, rp = rpID, flags = 0x05, counter = 2, clientChallenge, wrongSigner = false, type = "webauthn.get" } = {}) {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const credentialId = b64(randomBytes(32));
  const challenge = b64(randomBytes(32));
  const clientData = Buffer.from(JSON.stringify({ type, challenge: clientChallenge ?? challenge, origin: clientOrigin, crossOrigin: false }));
  const authData = Buffer.alloc(37);
  sha256(rp).copy(authData);
  authData[32] = flags;
  authData.writeUInt32BE(counter, 33);
  const signingKey = wrongSigner ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey : pair.privateKey;
  const signature = sign("sha256", Buffer.concat([authData, sha256(clientData)]), signingKey);
  return {
    response: {
      id: credentialId, rawId: credentialId, type: "public-key",
      response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(signature) },
      clientExtensionResults: {}
    },
    expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID,
    requireUserVerification: true,
    credential: { id: credentialId, publicKey: new Uint8Array(cosePublicKey(pair.publicKey)), counter: 1 }
  };
}

test("WebAuthn verifies a real ES256 assertion and advances the counter", async () => {
  const result = await verifyAuthenticationResponse(fixture());
  assert.equal(result.verified, true);
  assert.equal(result.authenticationInfo.newCounter, 2);
});

async function rejectsAssertion(options) {
  // Library versions may throw a verification error or return verified:false.
  let result;
  try { result = await verifyAuthenticationResponse(options); }
  catch { return; }
  assert.equal(result.verified, false);
}

test("WebAuthn rejects signatures from an unrelated private key", async () => {
  await rejectsAssertion(fixture({ wrongSigner: true }));
});

test("WebAuthn rejects mismatched challenge, origin and RP ID", async () => {
  await rejectsAssertion(fixture({ clientChallenge: b64(randomBytes(32)) }));
  await rejectsAssertion(fixture({ clientOrigin: "https://other.example.test" }));
  await rejectsAssertion(fixture({ rp: "other.example.test" }));
});

test("WebAuthn rejects missing presence or verification flags and wrong ceremony type", async () => {
  await rejectsAssertion(fixture({ flags: 0x01 }));
  await rejectsAssertion(fixture({ flags: 0x04 }));
  await rejectsAssertion(fixture({ type: "webauthn.create" }));
});

test("WebAuthn rejects repeated or decreased nonzero signature counters", async () => {
  await rejectsAssertion(fixture({ counter: 1 }));
  await rejectsAssertion(fixture({ counter: 0 }));
});
