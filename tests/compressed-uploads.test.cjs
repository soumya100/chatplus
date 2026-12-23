const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/group-api-harness.cjs");
const { uploadMedia } = h.loadRoute("src/lib/mediaUpload.ts");
const { uploadAIAttachment } = h.loadRoute("src/lib/ai/attachments.ts");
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
    assert.match(pathname, /^cp-gzip-v1\/[0-9]+\/text_plain\//);
    assert.equal(body.type, "application/gzip");
    assert.equal(new TextDecoder().decode(await restoreGzip(body.stream(), file.size, chatLimit)), await file.text());
  }
});

test("AI keeps a directly readable raster for the vision provider", async () => {
  h.reset();
  const image = new File([new Uint8Array(4096)], "photo.png", { type: "image/png" });
  await uploadAIAttachment(image);
  assert.equal(h.uploadCalls[0].body, image);
});
