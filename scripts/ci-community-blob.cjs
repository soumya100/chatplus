// Only preloaded by the disposable Next.js smoke server on port 3101.
const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.NEXTAUTH_URL, "http://127.0.0.1:3101");
assert.equal(process.env.REDIS_KEY_PREFIX, "ci-smoke:");
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input?.url ?? input);
  if (url.hostname !== "ci-smoke.public.blob.vercel-storage.com") return originalFetch(input, init);
  assert.equal(url.href, "https://ci-smoke.public.blob.vercel-storage.com/community-encrypted/fixture.bin");
  assert.equal(init?.method ?? input?.method ?? "GET", "GET");
  const bytes = await readFile(join(process.env.RUNNER_TEMP, "community-smoke.bin"));
  return new Response(bytes, { headers: { "Content-Length": String(bytes.length) } });
};
