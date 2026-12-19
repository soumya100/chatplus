const assert = require("node:assert/strict");

async function verifyAttachmentDownload(page, messageId, filename, path, bytes) {
  // Previous runs can leave attachments with the same filename in history.
  assert.match(messageId, /^[\w-]+$/);
  const message = page.locator("#message-" + messageId);
  const link = message.getByRole("link", { name: filename, exact: true });
  await link.waitFor({ state: "visible", timeout: 30000 });
  assert.equal(await link.getAttribute("href"), path, "attachment destination");
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 15000 }),
    link.click({ timeout: 10000 }),
  ]);
  assert.equal(download.suggestedFilename(), filename);
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), bytes);
}

module.exports = { verifyAttachmentDownload };
