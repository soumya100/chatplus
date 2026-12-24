const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/group-api-harness.cjs");
const { uploadMedia } = h.loadRoute("src/lib/mediaUpload.ts");
const { uploadAIAttachment, checkDraftFile } = h.loadRoute("src/lib/ai/attachments.ts");
const { restoreGzip, chatLimit } = h.loadRoute("src/lib/attachment-compression.ts");
const file = new File(["storage test\n".repeat(500)], "notes.txt", { type: "text/plain" });

test("chat and AI keep original metadata and issue a single compressed upload", async () => {
  for (const send of [() => uploadMedia(file, "owner--member"), () => uploadAIAttachment(file)]) {
    h.reset();
    const result = await send();
    assert.equal(result.fileName, file.name);
    assert.equal(result.fileSize, file.size);
    assert.equal(h.uploadCalls.length, 1);
    const { pathname, body } = h.uploadCalls[0];
    if ("storedSize" in result) assert.equal(result.storedSize, body.size);
    assert.match(pathname, /^cp-gzip-v1\/[0-9]+\/text_plain\//);
    assert.equal(body.type, "application/gzip");
    assert.equal(new TextDecoder().decode(await restoreGzip(body.stream(), file.size, chatLimit)), await file.text());
  }
});

test("AI keeps a directly readable raster for the vision provider", async () => {
  h.reset();
  const image = new File([new Uint8Array(4096)], "photo.png", { type: "image/png" });
  const result = await uploadAIAttachment(image);
  assert.equal(result.storedSize, image.size);
  assert.equal(h.uploadCalls[0].body, image);
});

test("rollback disables new chat and AI compressed writes while retaining readers", async t => {
  const key = "NEXT_PUBLIC_ATTACHMENT_COMPRESSION";
  const previous = process.env[key];
  t.after(()=>{ if (previous === undefined) delete process.env[key]; else process.env[key]=previous; });
  for (const send of [() => uploadMedia(file, "owner--member"), () => uploadAIAttachment(file)]) {
    delete process.env[key];
    h.reset();
    await send();
    const stored = h.uploadCalls[0].body;
    assert.equal(stored.type,"application/gzip");
    process.env[key]="off";
    h.reset();
    await send();
    assert.equal(h.uploadCalls.length,1);
    assert.equal(h.uploadCalls[0].body.type,"text/plain");
    assert.equal(await h.uploadCalls[0].body.text(),await file.text());
    assert.equal(new TextDecoder().decode(await restoreGzip(stored.stream(),file.size,chatLimit)),await file.text());
  }
});

test("AI skips identical files only within the active draft and same processing kind", async () => {
  const prefix = new Uint8Array(256 * 1024);
  const first = { id: "a", kind: "text", sourceFile: new File([prefix, "x"], "a.txt") };
  const copy = { id: "b", kind: "text", sourceFile: new File([prefix, "x"], "b.txt") };
  const changed = { ...copy, sourceFile: new File([prefix, "y"], "a.txt") };
  assert.equal(await checkDraftFile("b", () => [first, copy]), "duplicate");
  assert.equal(await checkDraftFile("b", () => [first, changed]), "ready");
  assert.equal(await checkDraftFile("b", () => [first, { ...copy, kind: "csv" }]), "ready");
  assert.equal(await checkDraftFile("b", () => [copy]), "ready");
  assert.equal(await checkDraftFile("b", () => [first]), "removed");
  let draft = [first, copy];
  const checking = checkDraftFile("b", () => draft);
  draft = [copy];
  assert.equal(await checking, "ready");
  draft = [first, copy];
  const removing = checkDraftFile("b", () => draft);
  draft = [first];
  assert.equal(await removing, "removed");
});
