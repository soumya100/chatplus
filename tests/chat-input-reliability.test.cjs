const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(
  path.join(__dirname, "../src/components/Chat/ChatInput.tsx"),
  "utf8"
);

test("failed message requests preserve the user's text draft for retry", () => {
  const send = source.slice(source.indexOf("const sendMessage = async"), source.indexOf("const enterPress"));
  const requestIndex = send.indexOf("await onSendMessage");
  const fallbackRequestIndex = send.indexOf("await axios.post('/api/message/send'");
  const clearIndex = send.indexOf("setInput('')");
  assert.ok(requestIndex >= 0 || fallbackRequestIndex >= 0, "message send request must exist");
  assert.ok(clearIndex > requestIndex || clearIndex > fallbackRequestIndex,
    "draft clearing must happen only after the send request resolves");
  assert.match(send, /catch \(error: any\)/);
  assert.match(send, /toast\.error/);
});

test("failed message requests preserve attachment and reply context", () => {
  const send = source.slice(source.indexOf("const sendMessage = async"), source.indexOf("const enterPress"));
  const requestIndex = Math.min(
    ...[send.indexOf("await onSendMessage"), send.indexOf("await axios.post('/api/message/send'")].filter(i => i >= 0)
  );
  assert.ok(send.indexOf("removeAttachment()") > requestIndex,
    "attachment preview and File object must be retained until send success");
  assert.ok(send.indexOf("onCancelReply?.()") > requestIndex,
    "reply context must remain available until send success");
});

test("unchanged composer retries reuse a stable request ID", () => {
  assert.match(source, /const \[pendingRequestId, setPendingRequestId\] = useState<string \| null>\(null\)/);
  assert.match(source, /const requestId = pendingRequestId \|\| nanoid\(\)/);
  assert.match(source, /await onSendMessage\(trimmed, mediaPayload, requestId\)/);
  assert.match(source, /requestId,\s*\n\s*\}\)/);
  assert.match(source, /if \(pendingRequestId\) setPendingRequestId\(null\)/);
});

test("chat composer exposes an accessible sending state and prevents duplicate submits", () => {
  assert.match(source, /aria-busy=\{isLoading\}/);
  assert.match(source, /role='status' aria-live='polite'/);
  assert.match(source, /\|\| isLoading\) return/);
  assert.match(source, /isLoading=\{isLoading\}/);
});

test("attachment preview object URLs are revoked when the user removes an attachment", () => {
  assert.match(source, /URL\.revokeObjectURL\(preview\)/);
  assert.match(source, /onClick=\{removeAttachment\}/);
});

test("composer controls cannot mutate the in-flight draft during submission", () => {
  assert.match(source, /disabled=\{isLoading\}/);
  assert.match(source, /onClick=\{\(\) => fileInputRef\.current\?\.click\(\)\}[\s\S]*?disabled=\{isLoading\}/);
});

test("Chat surfaces send failures to the composer instead of swallowing the rejected request", () => {
  const chat = fs.readFileSync(
    path.join(__dirname, "../src/components/Chat/index.tsx"),
    "utf8"
  );
  const handler = chat.slice(
    chat.indexOf("const handleSendMessage"),
    chat.indexOf("// Retry sending an errored message")
  );
  assert.match(handler, /status: 'error'/);
  assert.match(handler, /throw error/);
  assert.doesNotMatch(handler, /toast\.error/);
});

test("realtime reconnect reconciles durable messages and replaces optimistic duplicates", () => {
  const chat = fs.readFileSync(path.join(__dirname, "../src/components/Chat/Messages.tsx"), "utf8");
  assert.match(chat, /pusherClient\.connection\.bind\('state_change'/);
  assert.match(chat, /current === 'connected' && previous !== 'connected'/);
  assert.match(chat, /axios\.get<{ messages: Message\[\]; hasMore: boolean }>/);
  assert.match(chat, /existingMessage\.clientRequestId === serverMessage\.clientRequestId/);
  assert.match(chat, /message\.clientRequestId === incoming\.clientRequestId/);
  assert.match(chat, /pusherClient\.connection\.unbind\('state_change', connectionStateHandler\)/);
});

test("group typing indicators track multiple members independently and expire stale states", () => {
  const chat = fs.readFileSync(
    path.join(__dirname, "../src/components/Chat/index.tsx"),
    "utf8"
  );
  assert.match(chat, /const \[typingUserIds, setTypingUserIds\] = useState<string\[\]>\(\[\]\)/);
  assert.match(chat, /!isGroupChat && userId !== chatPartner\.id/);
  assert.match(chat, /previous\.includes\(userId\) \? previous : \[\.\.\.previous, userId\]/);
  assert.match(chat, /previous\.filter\(id => id !== userId\)/);
  // Cleanup captures the Map in a local constant before clearing every timer.
  assert.match(
    chat,
    /const typingTimeouts = typingTimeoutsRef\.current[\s\S]*?typingTimeouts\.forEach\(timeout => clearTimeout\(timeout\)\)/
  );
  // Reset happens in the same subscription effect after capturing its timer Map.
  assert.match(
    chat,
    /useEffect\(\(\) => \{\s*const typingTimeouts = typingTimeoutsRef\.current\s*setTypingUserIds\(\[\]\)/
  );
});

test("a completed media upload is reused after message-send failure instead of uploading duplicate blobs", () => {
  assert.match(source, /uploaded\?:\s*UploadedMediaResponse/);
  assert.match(source, /const uploadRes = attachment\.uploaded \|\| await uploadMedia\(attachment\.file, chatId\)/);
  assert.match(source, /setAttachment\(previous => previous \? \{ \.\.\.previous, uploaded: uploadRes \} : previous\)/);
  assert.match(source, /removeAttachment\(\)/);
});

test("message retry preserves voice duration and quoted reply metadata", () => {
  const chat = fs.readFileSync(
    path.join(__dirname, "../src/components/Chat/index.tsx"),
    "utf8"
  );
  const retry = chat.slice(
    chat.indexOf("const handleRetryMessage"),
    chat.indexOf("return (", chat.indexOf("const handleRetryMessage"))
  );
  assert.match(retry, /duration: failedMsg\.duration/);
  assert.match(retry, /replyTo: failedMsg\.replyTo/);
});

const { sameDraftFile, uploadMedia } = require("./helpers/group-api-harness.cjs").loadRoute("src/lib/mediaUpload.ts");

test("chat reselect compares bytes across chunk boundaries before reusing an upload", async () => {
  const block = new Uint8Array(256 * 1024);
  const make = (tail, name = "report.txt", type = "text/plain") =>
    new File([block, tail], name, { type, lastModified: 1 });
  const original = make("a");
  assert.equal(await sameDraftFile(original, make("a")), true);
  assert.equal(await sameDraftFile(original, make("b")), false);
  assert.equal(await sameDraftFile(original, make("aa")), false);
  assert.equal(await sameDraftFile(original, make("a", "other.txt")), false);
  assert.equal(await sameDraftFile(original, make("a", "report.txt", "application/octet-stream")), false);
});

test("chat reports the actual stored size for packed and unchanged files", async () => {
  const h = require("./helpers/group-api-harness.cjs");
  for (const text of ["small", "sample".repeat(2000)]) {
    h.reset();
    const file = new File([text], "report.txt", { type: "text/plain" });
    const result = await uploadMedia(file, "owner--member");
    assert.equal(result.storedSize, h.uploadCalls[0].body.size);
    assert.equal(result.fileSize, file.size);
    assert.equal(result.storedSize < file.size, text.length > 2048);
  }
});
