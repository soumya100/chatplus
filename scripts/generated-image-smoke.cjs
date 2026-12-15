const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

// Mount just the saved-image card in a blank tab without a session or an
// image provider. Use a native image for the unoptimized Next image here.
module.exports = async function generatedImageSmoke(context) {
  const page = await context.newPage();
  try {
    page.setDefaultTimeout(8000);
    const source = fs.readFileSync(path.join(__dirname, "../src/components/ai/AIChat.tsx"), "utf8");
    const file = ts.createSourceFile("AIChat.tsx", source, ts.ScriptTarget.Latest, true);
    const card = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "GeneratedImageCard");
    assert.ok(card);
    const fixture = ts.transpileModule(`
      const {useState} = React;
      const Image = ({unoptimized, ...props}) => <img {...props} />;
      const Download = () => null, ImageIcon = Download, Wand2 = Download;
      ${card.getText(file)}
      ReactDOM.createRoot(document.getElementById("fixture")).render(
        <GeneratedImageCard src="https://media.invalid/example.jpg" busy={false}
          onRegenerate={() => {document.querySelector("output").textContent = "requested"}} />
      );
    `, { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2020 } }).outputText;
    let requests = 0;
    await page.route("https://media.invalid/example.jpg", route => {
      requests++;
      return requests === 1
        ? route.fulfill({status:404, body:"Blob not found"})
        : route.fulfill({status:200, contentType:"image/svg+xml", body:'<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>'});
    });
    await page.setContent('<div id="fixture"></div><output>idle</output>');
    for (const pkg of ["react", "react-dom"]) {
      await page.addScriptTag({path:path.join(path.dirname(require.resolve(pkg)), "umd", pkg + ".production.min.js")});
    }
    await page.addScriptTag({content:fixture});
    await page.getByText(/saved image is unavailable/).waitFor();
    const download = page.getByRole("button", {name:"Download"});
    const open = page.getByRole("link", {name:"Open full size"});
    assert.equal(await download.count(), 0);
    assert.equal(await open.count(), 0);
    assert.equal(await page.getByRole("button", {name:"Regenerate"}).isEnabled(), true);
    await page.getByRole("button", {name:"Retry loading"}).click();
    await page.waitForFunction(() => document.querySelector("img")?.naturalWidth > 0);
    assert.equal(requests, 2);
    assert.equal(await page.locator("output").textContent(), "idle");
    assert.ok(await download.isVisible());
    assert.ok(await open.isVisible());
    console.log("Saved AI image 404 and recovery passed");
  } finally {
    await page.close();
  }
};
