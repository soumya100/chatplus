const assert = require("node:assert/strict");

async function runSoak(accounts, groupId, soakSeconds, request) {
  assert.ok(Number.isFinite(soakSeconds) && soakSeconds >= 30 && soakSeconds <= 600);
  const chatId = "group--" + groupId;
  const started = Date.now();
  const deadline = started + soakSeconds * 1000;
  const samples = [];
  let requests = 0;

  async function worker(account, isMember) {
    while (Date.now() < deadline) {
      const iterationStart = Date.now();
      const routes = isMember
        ? [`/api/group/${encodeURIComponent(groupId)}/features`, `/api/message/history?chatId=${encodeURIComponent(chatId)}&limit=10`]
        : [`/api/group/${encodeURIComponent(groupId)}/members`];
      for (const route of routes) {
        const status = await request(account, route);
        const expected = isMember ? 200 : 403;
        assert.equal(status, expected, `${account.label} soak request: HTTP ${status}`);
        requests += 1;
      }
      samples.push(Date.now() - iterationStart);
      const remaining = deadline - Date.now();
      if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(3000, remaining)));
    }
  }

  await Promise.all([
    worker(accounts.admin, true),
    worker(accounts.member, true),
    worker(accounts.outsider, false),
  ]);

  assert.ok(requests >= 5, "all three roles must complete a batch");
  samples.sort((a, b) => a - b);
  const percentile = p => samples[Math.min(samples.length - 1, Math.floor(samples.length * p))] || 0;
  console.log(JSON.stringify({
    soakSeconds,
    concurrentAccounts: 3,
    requestBatches: samples.length,
    httpRequests: requests,
    batchLatencyMs: { p50: percentile(0.50), p95: percentile(0.95), max: samples.at(-1) || 0 },
  }, null, 2));
}

module.exports = { runSoak };
