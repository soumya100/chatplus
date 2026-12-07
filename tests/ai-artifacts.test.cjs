const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");

function load(file, dependencies = {}) {
  const module = { exports: {} };
  const compiled = ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function("require", "module", "exports", compiled)(name => dependencies[name] || require(name), module, module.exports);
  return module.exports;
}
const spec = load("src/lib/ai/artifacts.ts");
const { buildLocalArtifact } = load("src/lib/ai/artifact-files.ts", { "./artifacts": spec });
const { detectArtifactFormat, parseArtifact, artifactFilename } = spec;

test("document intents distinguish actual outputs from instructions and input attachments", () => {
  for (const [prompt, format] of [
    ["Generate a PDF report about goals", "pdf"], ["Please create a Word document", "docx"],
    ["Make it an Excel workbook", "xlsx"], ["Give me the data as CSV", "csv"],
    ["Export this as a PDF", "pdf"], ["Make a text file", "txt"], ["Write a markdown file", "md"],
    ["PDF please", "pdf"], ["How can I generate a PDF?", undefined],
    ["Summarize this PDF", undefined], ["Write a script to generate Excel", undefined],
    ["Create a summary of this PDF", undefined],
  ]) assert.equal(detectArtifactFormat(prompt), format, prompt);
});

test("untrusted model output must match the selected format and schema", () => {
  const valid = parseArtifact("pdf", '{"title":"Budget","markdown":"## Overview\\nContent"}');
  assert.equal(valid.format, "pdf");
  assert.equal(artifactFilename(valid), "Budget.pdf");
  assert.throws(() => parseArtifact("pdf", '{"title":"Missing"}'));
  assert.throws(() => parseArtifact("pdf", '{"title":"Fake","format":"xlsx","markdown":"text"}'));
  assert.throws(() => parseArtifact("xlsx", '{"title":"Invalid","sheets":[{"name":"Test","rows":[["A","B"],[1]]}]}'));
  assert.throws(() => parseArtifact("csv", '{"title":"Invalid","sheets":[{"name":"One","rows":[["A"]]},{"name":"Two","rows":[["B"]]}]}'));
  assert.throws(() => parseArtifact("docx", "Here is your generated document"));
});

test("XLSX renderer preserves numeric cells, independent sheets and literal formula-like strings", async () => {
  const artifact = parseArtifact("xlsx", JSON.stringify({ title: "Budget", sheets: [
    { name: "Costs", rows: [["Item","Cost"],["=1+1",123.5]] },
    { name: "Costs", rows: [["Month","Active"],["Jan",true]] }
  ] }));
  const blob = await buildLocalArtifact(artifact);
  const XLSX = require("xlsx");
  const book = XLSX.read(Buffer.from(await blob.arrayBuffer()), { type: "buffer" });
  assert.deepEqual(book.SheetNames, ["Costs", "Costs 2"]);
  assert.equal(book.Sheets.Costs.B2.v, 123.5);
  assert.equal(book.Sheets.Costs.A2.v, "=1+1");
  assert.equal(book.Sheets.Costs.A2.f, undefined);
});

test("CSV output is CSV, quoted, UTF-8 and protects against formula injection", async () => {
  const artifact = parseArtifact("csv", JSON.stringify({ title: "Data", sheets: [{ name: "Data", rows: [["Item","Amount"],["=cmd", -42],['a,"b"', 5]] }] }));
  const blob = await buildLocalArtifact(artifact);
  const text = await blob.text();
  assert.match(blob.type, /^text\/csv/);
  assert.ok(text.includes('"\'=cmd","-42"'));
  assert.ok(text.includes('"a,""b"""'));
});

test("DOCX is a real OOXML ZIP with escaped Unicode, document and relationship entries", async () => {
  const artifact = parseArtifact("docx", JSON.stringify({ title: "বাংলা & <Report>", markdown: "## Heading\nText <script> & more\n| Item | Amount |\n| --- | --- |\n| Tea | 12 |" }));
  const blob = await buildLocalArtifact(artifact);
  const bytes = Buffer.from(await blob.arrayBuffer());
  assert.equal(bytes.readUInt32LE(0), 0x04034b50);
  const entries = {};
  let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    const size = bytes.readUInt32LE(offset + 18), nameLen = bytes.readUInt16LE(offset + 26), extra = bytes.readUInt16LE(offset + 28);
    const name = bytes.subarray(offset + 30, offset + 30 + nameLen).toString();
    const dataStart = offset + 30 + nameLen + extra;
    entries[name] = bytes.subarray(dataStart, dataStart + size).toString();
    offset = dataStart + size;
  }
  assert.ok(entries["[Content_Types].xml"]);
  assert.ok(entries["_rels/.rels"]);
  assert.match(entries["word/document.xml"], /বাংলা &amp; &lt;Report&gt;/);
  assert.match(entries["word/document.xml"], /&lt;script&gt;/);
  assert.match(entries["word/document.xml"], /<w:tbl>/);
  assert.equal(bytes.readUInt32LE(offset), 0x02014b50);
});

test("text and markdown render as their own actual formats", async () => {
  const content = { title: "Notes", markdown: "## Topic\nHello" };
  const txt = await buildLocalArtifact(parseArtifact("txt", JSON.stringify(content)));
  const md = await buildLocalArtifact(parseArtifact("md", JSON.stringify(content)));
  assert.equal(await txt.text(), "Notes\n\nTopic\nHello");
  assert.equal(await md.text(), "# Notes\n\n## Topic\nHello");
});
