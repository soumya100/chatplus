const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const compiled = ts.transpileModule(fs.readFileSync("src/lib/e2ee/identity-comparison.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = { exports: {} };
new Function("require", "module", "exports", compiled)(require, mod, mod.exports);
const { publicIdentityCode, comparePublicIdentity, comparisonStatus } = mod.exports;
const scope = "a".repeat(64), local = "local-device";
const key = n => Buffer.alloc(32,n).toString("base64").replace(/=+$/, "");
const device = { deviceId:"other-device", name:"Other browser", ed25519:key(1), curve25519:key(2), revokedAt:null };

test("manual identity comparison pins both keys for this account and device only", () => {
  const code = publicIdentityCode(scope, device);
  const pin = comparePublicIdentity(scope,local,device,code,undefined,123);
  assert.equal(comparisonStatus(device,pin),"matched");
  assert.equal(pin.comparedAt,123);
  assert.equal(comparisonStatus(device),"uncompared");
  assert.throws(()=>comparePublicIdentity("b".repeat(64),local,device,code));
  assert.throws(()=>comparePublicIdentity(scope,device.deviceId,device,code));
  assert.throws(()=>comparePublicIdentity(scope,local,{...device,deviceId:"another-device"},code));
  assert.throws(()=>comparePublicIdentity(scope,local,{...device,revokedAt:100},code));
  assert.throws(()=>comparePublicIdentity(scope,local,device,code+"junk"));
  assert.throws(()=>publicIdentityCode(scope,{...device,ed25519:"not-a-public-key"}));
});
test("changed keys and revoked devices never inherit a matching comparison", () => {
  const pin=comparePublicIdentity(scope,local,device,publicIdentityCode(scope,device));
  for(const field of ["ed25519","curve25519"]){
    const changed={...device,[field]:key(3)};
    assert.equal(comparisonStatus(changed,pin),"changed");
    assert.throws(()=>comparePublicIdentity(scope,local,changed,publicIdentityCode(scope,changed),pin));
    assert.throws(()=>comparePublicIdentity(scope,local,changed,publicIdentityCode(scope,device)));
  }
  assert.equal(comparisonStatus({...device,revokedAt:123},pin),"revoked");
  assert.equal(comparePublicIdentity(scope,local,device,publicIdentityCode(scope,device),pin).comparedAt,pin.comparedAt);
});
