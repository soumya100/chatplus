const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const source = fs.readFileSync("src/lib/e2ee/enrollment-contract.ts", "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = { exports: {} };
new Function("require", "module", "exports", compiled)(require, mod, mod.exports);
const { validateEnrollmentStatement } = mod.exports;
test("browser signs only the exact account, origin, local device and fresh challenge", () => {
  const now = 1000000, origin = "https://chat.example.test", account = "fixture";
  const device = { deviceId: "fixture-device", name: "Fixture", ed25519: "signing", curve25519: "exchange" };
  const id = "a".repeat(64), expires = now+120000;
  const parts = ["chatplus-e2ee-device-registration-v1",origin,account,2,id,device.deviceId,device.name,device.ed25519,device.curve25519,expires];
  const challenge = { challengeId:id, expiresAt:expires, statement:JSON.stringify(parts) };
  assert.equal(validateEnrollmentStatement(challenge,account,origin,device,now),challenge.statement);
  for (const i of [0,1,2,4,5,6,7,8,9]) {
    const changed = [...parts]; changed[i]="substituted";
    assert.throws(() => validateEnrollmentStatement({...challenge,statement:JSON.stringify(changed)},account,origin,device,now));
  }
  assert.throws(() => validateEnrollmentStatement(challenge,"other",origin,device,now));
  assert.throws(() => validateEnrollmentStatement(challenge,account,origin,device,expires));
  assert.throws(() => validateEnrollmentStatement({...challenge,statement:JSON.stringify([...parts,"extra"])},account,origin,device,now));
});
