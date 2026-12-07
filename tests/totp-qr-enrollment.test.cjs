const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { QRCodeSVG } = require("qrcode.react");
const ts = require("typescript");

test("authenticator QR renders locally from the real TOTP enrollment URI", () => {
  const source = fs.readFileSync("src/lib/totp.ts", "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)(name => name === "@/lib/db" ? { db: {} } : require(name), mod, mod.exports);
  const secret = mod.exports.generateTotpSecret();
  const uri = mod.exports.createTotpUri(secret, "fixture@example.test");
  const parsed = new URL(uri);
  assert.equal(parsed.protocol, "otpauth:");
  assert.equal(parsed.hostname, "totp");
  assert.equal(parsed.searchParams.get("secret"), secret);
  assert.equal(parsed.searchParams.get("algorithm"), "SHA1");
  assert.equal(parsed.searchParams.get("digits"), "6");
  assert.equal(parsed.searchParams.get("period"), "30");
  const props = { value: uri, size: 224, level: "M", marginSize: 4, bgColor: "#ffffff", fgColor: "#000000", title: "Authenticator setup QR code" };
  const svg = renderToStaticMarkup(React.createElement(QRCodeSVG, props));
  assert.match(svg, /<svg/);
  assert.match(svg, /<title>Authenticator setup QR code<\/title>/);
  assert.match(svg, /<path[^>]*d="/);
  assert.doesNotMatch(svg, /<(?:image|script|foreignObject)\b|(?:href|src)=/i);
  assert.ok(!svg.includes(secret), "Do not include raw secret in SVG metadata");
  const replacement = mod.exports.createTotpUri(mod.exports.generateTotpSecret(), "fixture@example.test");
  const newSvg = renderToStaticMarkup(React.createElement(QRCodeSVG, { ...props, value: replacement }));
  assert.notEqual(svg, newSvg);
});

test("security settings uses the current enrollment QR, retains manual setup and clears enrollment after verification or cancellation", () => {
  const page = fs.readFileSync("src/app/(dashboard)/dashboard/security/page.tsx", "utf8");
  assert.match(page, /<QRCodeSVG value=\{setup.otpauthUrl\}/);
  assert.match(page, /marginSize=\{4\}/);
  assert.match(page, /id="totp-secret" readOnly value=\{setup.secret\}/);
  assert.match(page, /enrollmentId: setup\?\.enrollmentId/);
  assert.match(page, /setRecoveryCodes\(data.recoveryCodes \|\| \[\]\)\s*setSetup\(null\)/);
  assert.match(page, /onClick=\{\(\) => \{ setSetup\(null\); setCode\(""/);
});
