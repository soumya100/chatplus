const test = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { gzipSync } = require("node:zlib");
const { prepareUpload, packedUrl, restoreGzip, chatLimit } = require("../src/lib/attachment-compression.ts");

const host = "https://demo.public.blob.vercel-storage.com/";
const data = Buffer.from("repeatable content\n".repeat(4096));
for (const type of ["text/plain", "application/pdf", "video/mp4", "audio/webm", "image/png", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]) {
  test("lossless storage and provider suffix: " + type, async () => {
    const { path, body } = await prepareUpload("original", new Blob([data], { type }));
    assert.equal(body.type, "application/gzip");
    assert.ok(body.size < data.length * 0.95);
    const info = packedUrl(host + path.replace(".gz", "-Random123.gz"), chatLimit);
    assert.deepEqual(info, { size: data.length, type });
    assert.deepEqual(Buffer.from(await restoreGzip(body.stream(), info.size, chatLimit)), data);
  });
}

test("raw bytes and paths are preserved when compression cannot help", async () => {
  for (const bytes of [Buffer.from("small"), randomBytes(65536), gzipSync(randomBytes(16384))]) {
    const body = new Blob([bytes], { type: "application/zip" });
    const stored = await prepareUpload("archive.zip", body);
    assert.equal(stored.body, body);
    assert.equal(stored.path, "archive.zip");
  }
  assert.equal(packedUrl(host + "old-file.gz", chatLimit), null);
  assert.equal(packedUrl("/api/community/room/announcements?attachment=id", chatLimit), null);
});

test("malformed paths, foreign hosts and excessive expanded size fail closed", () => {
  const path = "cp-gzip-v1/10000/text_plain/id.gz";
  assert.throws(() => packedUrl(host + path, 9999));
  assert.throws(() => packedUrl(host + path.replace("10000", "0"), chatLimit));
  assert.throws(() => packedUrl("https://example.org/" + path, chatLimit));
  assert.throws(() => packedUrl(host + path + "?query", chatLimit));
});

test("truncation, corrupt gzip, excessive input and size mismatch reject without partial data", async () => {
  const gzip = gzipSync(data);
  const corrupt = Buffer.from(gzip);
  corrupt[corrupt.length - 8] ^= 1;
  for (const [payload, size] of [[gzip, data.length-1], [gzip, data.length+1], [gzip, 32],
      [gzip.subarray(0,-5), data.length], [corrupt, data.length], [gzip, chatLimit+1]]) {
    await assert.rejects(restoreGzip(new Blob([payload]).stream(), size, chatLimit));
  }
});
