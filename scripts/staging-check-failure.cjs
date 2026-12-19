// Never log Playwright messages, assertion values, URLs or response bodies.
function failureLocation(error) {
  const frames = String(error?.stack || "").split("\n").filter(line => /^\s+at /.test(line));
  return frames.flatMap(line => {
    const match = line.match(/(?:^|[\\/])(staging-community-e2e|community-journey|verify-attachment-download|staging-e2ee-messages|staging-passkeys-e2e|staging-validation)\.cjs:(\d+):(\d+)\)?$/);
    return match ? [match[1] + ".cjs:" + match[2] + ":" + match[3]] : [];
  }).slice(0, 3);
}
module.exports = { failureLocation };
