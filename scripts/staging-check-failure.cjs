// Never log Playwright messages, assertion values, URLs or response bodies.
function failureLocation(error) {
  const frames = String(error?.stack || "").split("\n").filter(line => /^\s+at /.test(line));
  return frames.flatMap(line => {
    const match = line.match(/(?:^|[\\/])(staging-accessibility|authenticated-accessibility|staging-community-e2e|community-journey|verify-attachment-download|staging-e2ee-messages|staging-browser-login|staging-passkeys-e2e|staging-validation)\.cjs:(\d+):(\d+)\)?$/);
    return match ? [match[1] + ".cjs:" + match[2] + ":" + match[3]] : [];
  }).slice(0, 3);
}
const safeErrorNames = new Set([
  "Error", "AssertionError", "TypeError", "ReferenceError", "SyntaxError", "RangeError",
  "URIError", "EvalError", "AggregateError", "DOMException", "TimeoutError", "ChunkLoadError",
]);
function safeErrorName(error) {
  return safeErrorNames.has(error?.name) ? error.name : "UnknownError";
}

// Keep browser diagnostics useful without exposing user data, URLs or exception messages.
function browserErrorSummary(role, error, url) {
  const routes = new Map([
    ["/login", "login"], ["/dashboard", "dashboard"],
    ["/dashboard/communities", "communities"], ["/dashboard/superadmin", "superadmin"],
  ]);
  let screen = "other";
  try { screen = routes.get(new URL(url).pathname) || "other"; } catch {}
  return {
    role: role === "owner" || role === "moderator" ? role : "unknown",
    screen,
    kind: safeErrorName(error),
  };
}
module.exports = { failureLocation, safeErrorName, browserErrorSummary };
