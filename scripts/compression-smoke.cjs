const ts = require("typescript");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

module.exports = async function compressionSmoke(page) {
  const code = fs.readFileSync(path.join(__dirname, "../src/lib/attachment-compression.ts"), "utf8");
  const js = ts.transpileModule(code, { compilerOptions: {
    target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS,
  }}).outputText;
  await page.addScriptTag({ content: "(function(exports, process) {\n" + js + "\n})(window.attachmentTest = {}, {env:{}});" });
  await page.addScriptTag({ content: "(function(exports, process) {\n" + js + "\n})(window.rollbackTest = {}, {env:{NEXT_PUBLIC_ATTACHMENT_COMPRESSION:'off'}});" });
  const result = await page.evaluate(async () => {
    const { prepareUpload, packedUrl, restoreGzip, chatLimit } = window.attachmentTest;
    const original = "ChatPlus browser round trip ✓\n".repeat(1024);
    const file = new File([original], "notes.txt", { type: "text/plain" });
    const stored = await prepareUpload(file.name, file);
    const meta = packedUrl("https://fixture.public.blob.vercel-storage.com/" + stored.path, chatLimit);
    if (!meta || stored.body.size >= file.size) return false;
    const rollback = window.rollbackTest;
    const plain = await rollback.prepareUpload(file.name, file);
    if (plain.body !== file || plain.path !== file.name) return false;
    const initial = await restoreGzip(stored.body.stream(), meta.size, chatLimit);
    const data = await rollback.restoreGzip(stored.body.stream(), meta.size, chatLimit);
    if (new TextDecoder().decode(initial) !== original) return false;
    const url = URL.createObjectURL(new Blob([data], { type: meta.type }));
    try {
      const response = await fetch(url);
      return (await response.text()) === original;
    } finally { URL.revokeObjectURL(url); }
  });
  assert.equal(result, true, "Browser compression must preserve the original file");
};
