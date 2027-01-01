const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = relativePath => fs.readFileSync(path.join(root, relativePath), "utf8");

function walk(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const target = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(target) : [target];
  });
}

test("the API route inventory is complete and every route exports an HTTP handler", () => {
  const apiRoot = path.join(root, "src/app/api");
  const routes = walk(apiRoot).filter(file => /route\.(ts|js)$/.test(file));
  assert.equal(routes.length, 67, "update this inventory assertion when adding or removing API routes");

  for (const file of routes) {
    const source = fs.readFileSync(file, "utf8");
    assert.match(source, /export\s+async\s+function\s+(GET|POST|PUT|PATCH|DELETE)|export\s+\{\s*handler\s+as\s+GET,\s*handler\s+as\s+POST\s*\}/, path.relative(root, file));
  }
});

test("protected API routes have an explicit authentication boundary", () => {
  const apiRoot = path.join(root, "src/app/api");
  const routes = walk(apiRoot).filter(file => /route\.(ts|js)$/.test(file));
  const retiredRoutes = new Set(["totp/enroll", "totp/verify", "totp/disable", "totp/status", "login/primary", "login-otp", "login-otp/verify"].map(endpoint => `auth/${endpoint}/route.ts`));
  const publicProtocolRoutes = new Set([
    "auth/[...nextauth]/route.ts",
    "auth/register/route.ts",
    "auth/email-otp/route.ts",
    "auth/email-otp/verify/route.ts",
    "auth/email-login/route.ts",
    "auth/passkeys/login/route.ts",
    "auth/password-reset/request/route.ts",
    "auth/password-reset/confirm/route.ts",
  ]);

  for (const file of routes) {
    const relative = path.relative(apiRoot, file).replaceAll(path.sep, "/");
    if (publicProtocolRoutes.has(relative)) continue;
    const source = fs.readFileSync(file, "utf8");
    if (retiredRoutes.has(relative)) {
      assert.match(source, /status: 410/);
      assert.doesNotMatch(source, /db\.|fetchRedis|bcrypt|signIn\(/);
      continue;
    }
    assert.match(
      source,
      /getServerSession|getToken|CRON_SECRET|Authorization|authorization|authOptions/,
      `No explicit auth boundary found in ${relative}`
    );
  }

  const resetRequest = read("src/app/api/auth/password-reset/request/route.ts")
  const resetConfirm = read("src/app/api/auth/password-reset/confirm/route.ts")
  assert.ok(resetRequest.includes("rateLimit"))
  assert.ok(resetRequest.includes("randomBytes(32)"))
  assert.ok(resetRequest.includes('createHash("sha256")'))
  assert.ok(resetRequest.includes("If an account matches"))
  assert.ok(resetConfirm.includes("token: z.string().regex"))
  assert.ok(resetConfirm.includes("consume-password-reset-token-v1"))
  assert.ok(resetConfirm.includes("rateLimit"))
});

test("AI attachment client sends metadata through Blob clientPayload and route validates it", () => {
  const client = read("src/lib/ai/attachments.ts");
  const route = read("src/app/api/ai/attachments/upload/route.ts");
  assert.match(client, /clientPayload:\s*JSON\.stringify\(\{\s*contentType:\s*mimeType,\s*fileName\s*\}\)/);
  assert.match(route, /onBeforeGenerateToken:\s*async\s*\(pathname,\s*clientPayload\)/);
  assert.match(route, /JSON\.parse\(clientPayload\s*\|\|\s*"\{\}"\)/);
  assert.doesNotMatch(route, /body\?\.payload\?\.contentType/);
});

test("AI image generation failure releases the composer and attachment control", () => {
  const source = read("src/components/ai/AIChat.tsx");
  assert.match(source, /setBusy\(false\)\s+setImageMode\(false\)\s+abortRef\.current\s*=\s*null/);
  assert.match(source, /onClick=\{\(\)\s*=>\s*\{\s*if\s*\(imageMode\)\s*setImageMode\(false\);\s*fileInputRef\.current\?\.click\(\)\s*\}\}\s+disabled=\{busy\}/);
});

test("chat mounts the member manager and activity panel instead of only toggling state", () => {
  const source = read("src/components/Chat/index.tsx");
  assert.match(source, /<GroupMembersManager\b/);
  assert.match(source, /<GroupFeaturesPanel\b/);
  assert.match(source, /setIsMembersManagerOpen\(true\)/);
  assert.match(source, /setIsGroupFeaturesOpen\(true\)/);
});

test("group update subscriptions use the same event names as the management API", () => {
  const chat = read("src/components/Chat/index.tsx");
  const manage = read("src/app/api/group/[groupId]/manage/route.ts");
  for (const eventName of ["group_updated", "group_deleted", "group_removed"]) {
    assert.ok(chat.includes(eventName), `chat is missing subscription for ${eventName}`);
    assert.ok(manage.includes(eventName), `API is missing event emission for ${eventName}`);
  }
});

test("member profile endpoint applies membership authorization and a field allow-list", () => {
  const source = read("src/app/api/group/[groupId]/members/route.ts");
  assert.match(source, /getServerSession\(authOptions\)/);
  assert.match(source, /memberIds\s*\|\|\s*\[\]\)\.includes\(userId\)/);
  assert.match(source, /return\s*\{\s*id,\s*name:/);
  assert.doesNotMatch(source, /return\s*\{[^}]*email:/s);
});

test("group member removal confirmation closes independently from the parent dialog", () => {
  const source = read("src/components/Chat/GroupMembersManager.tsx");
  for (const term of ["promote", "demote", "remove", "DialogUI", "confirmRemoveMember", "toast.error", "onGroupUpdated"]) {
    assert.ok(source.includes(term), `member manager is missing ${term}`);
  }
  assert.match(source, /onClose=\{\(\)\s*=>\s*\{\s*if\s*\(!isRemoveDialogOpen\)\s*onClose\(\)/);
  assert.match(source, /closeHandler=\{\(open\)\s*=>\s*\{\s*setIsRemoveDialogOpen\(open\)/);
  assert.match(source, /onClick=\{\(\)\s*=>\s*\{\s*setIsRemoveDialogOpen\(false\);\s*setPendingRemovalId\(null\)\s*\}\}/);
  assert.doesNotMatch(source, /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/);
});

// Inspect call expressions instead of matching arbitrary text. Keep the
// conservative member-call restriction, with one narrowly scoped exception
// for the native Matrix SAS confirmation (not a DOM confirmation dialog).
function findDialogCalls(source, relativePath) {
  const ts = require("typescript");
  const ast = ts.createSourceFile(relativePath, source, ts.ScriptTarget.Latest, true);
  const hits = [];
  const forbidden = new Set(["alert", "confirm", "prompt"]);
  function unwrap(node) {
    while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) ||
      ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) node = node.expression;
    return node;
  }
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      let name, receiver;
      if (ts.isIdentifier(callee)) name = callee.text;
      else if (ts.isPropertyAccessExpression(callee)) {
        name = callee.name.text;
        receiver = unwrap(callee.expression);
      } else if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) {
        name = callee.argumentExpression.text;
        receiver = unwrap(callee.expression);
      }
      if (forbidden.has(name)) {
        // Permit precisely the guarded SDK call in its verification controller.
        // All other confirm/alert/prompt calls, even in this file, still fail.
        const nativeSasConfirmation = relativePath === "src/lib/e2ee/browser-enrollment.ts" &&
          name === "confirm" && ts.isPropertyAccessExpression(callee) && !callee.questionDotToken &&
          !node.questionDotToken && receiver && ts.isIdentifier(receiver) && receiver.text === "session" &&
          node.arguments.length === 0 && ts.isAwaitExpression(node.parent) &&
          ts.isVariableDeclaration(node.parent.parent) && ts.isIdentifier(node.parent.parent.name) &&
          node.parent.parent.name.text === "requests";
        if (!nativeSasConfirmation) hits.push({ line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1, name });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return hits;
}

test("application source contains no native browser alert, confirm, or prompt calls", () => {
  const sourceRoot = path.join(root, "src");
  const sourceFiles = walk(sourceRoot).filter(file => /\.(?:[cm]?[jt]sx?)$/.test(file) && !file.includes(path.sep+"api"+path.sep));
  for (const file of sourceFiles) {
    const relative = path.relative(root, file).replaceAll(path.sep, "/");
    const source = fs.readFileSync(file, "utf8");
    assert.deepEqual(findDialogCalls(source, relative), [], "Native browser dialog call found in "+relative);
  }
});

test("native SAS confirmation exception preserves native browser dialog restrictions", () => {
  const sasFile = "src/lib/e2ee/browser-enrollment.ts";
  const source = read(sasFile);
  // The exception is only for the exact existing guarded native SDK call.
  assert.match(source, /value instanceof sdk\.Sas/);
  assert.match(source, /state\.phase!=="compare"\|\|!matchesSasComparison\(state,comparedBinding\)\|\|!session\|\|expiresAt<=Date\.now\(\)/);
  assert.match(source, /const requests=await session\.confirm\(\)/);
  const sdkCall = "async function example(){const requests=await session.confirm()}";
  assert.deepEqual(findDialogCalls(sdkCall, sasFile), []);
  assert.equal(findDialogCalls(sdkCall, "src/components/Other.tsx").length, 1);
  for (const sample of [
    "confirm('unsafe')", "window.confirm('unsafe')", "globalThis.alert('unsafe')",
    "window['prompt']('unsafe')", "window?.confirm?.('unsafe')",
    "session.confirm('unsafe')", "session.confirm()", "other.confirm()",
    "async function example(){const requests=await window.confirm()}",
  ]) assert.equal(findDialogCalls(sample, sasFile).length, 1, sample);
  assert.deepEqual(findDialogCalls("// confirm('text')\nconst text='alert(hello)';", sasFile), []);
});

test("group settings keep admin-only controls, tabs, and responsive modal boundaries", () => {
  const source = read("src/components/Chat/GroupSettingsModal.tsx");
  for (const term of ["general", "permissions", "privacy", "isAdmin", "max-h-[100dvh]", "overflow-hidden"]) {
    assert.ok(source.includes(term), `settings modal is missing ${term}`);
  }
  assert.match(source, /GroupPrivacySettings/);
});

test("privacy settings serialize writes and restore state after a failed request", () => {
  const source = read("src/components/Chat/GroupPrivacySettings.tsx");
  assert.match(source, /if\s*\(saving\)\s*return/);
  assert.match(source, /setPreferences\(previous\)/);
  assert.match(source, /disabled=\{saving\}/);
});

test("group activity preserves drafts when an API mutation fails", () => {
  const source = read("src/components/Chat/GroupFeaturesPanel.tsx");
  assert.match(source, /const\s+saved\s*=\s*await\s+act/);
  assert.match(source, /if\s*\(saved\)/);
  assert.match(source, /toast\.error/);
});

test("group routes use Next.js 15 async route params", () => {
  for (const relative of [
    "src/app/api/group/[groupId]/members/route.ts",
    "src/app/api/group/[groupId]/manage/route.ts",
    "src/app/api/group/[groupId]/features/route.ts",
    "src/app/api/group/[groupId]/pin/route.ts",
  ]) {
    const source = read(relative);
    assert.match(source, /params:\s*Promise<\{\s*groupId:\s*string\s*\}>/);
    assert.doesNotMatch(source, /params\.groupId/);
  }
});

test("the group settings and activity APIs use bounded validation and membership checks", () => {
  const manage = read("src/app/api/group/[groupId]/manage/route.ts");
  const features = read("src/app/api/group/[groupId]/features/route.ts");
  const pins = read("src/app/api/group/[groupId]/pin/route.ts");
  const privacy = read("src/app/api/user/group-preferences/route.ts");

  assert.match(manage, /discriminatedUnion/);
  assert.match(manage, /max\(500\)/);
  assert.match(features, /options:\s*z\.array/);
  assert.match(features, /\.max\(10\)/);
  assert.match(features, /memberIds\s*\|\|\s*\[\]\)\.includes\(userId\)/);
  assert.match(pins, /messageId:\s*z\.string\(\)\.min\(1\)/);
  assert.match(pins, /message\.senderId\s*==\s*"system"\s+or\s+message\.isDeleted/);
  assert.match(privacy, /notifications:\s*z\.enum\(\["all",\s*"muted"\]\)/);
});


test("group message sending preserves creator permissions for legacy empty admin lists", () => {
  const source = read("src/app/api/message/send/route.ts");
  // The legacy fallback (empty adminIds -> creator administers) lives in the
  // shared resolveAdminIds helper; every group route must derive admins there.
  assert.match(source, /resolveAdminIds\(group\)\.includes\(session\.user\.id\)/);
  assert.match(read("src/lib/group.ts"), /group\.adminIds\?\.length\s*\?\s*group\.adminIds\s*:\s*\[group\.creatorId\]/);
  assert.match(source, /onlyAdminsCanSendMessages\s*\|\|\s*group\.settings\?\.announcementsOnly/);
  assert.match(source, /Request body must be valid JSON/);
});

test("member invitations enforce explicit admin-approval and disabled-invite policies", () => {
  const source = read("src/app/api/group/members/add/route.ts");
  assert.match(source, /approvalRequired\s*&&\s*!isAdmin/);
  assert.match(source, /allowMemberInvites\s*===\s*false/);
  assert.match(source, /Promise\.allSettled/);
});


test("global controls use accessible premium checkbox and radio styling", () => {
  const styles = read("src/app/globals.css");
  assert.match(styles, /input\[type="checkbox"\][\s\S]*input\[type="radio"\]/);
  assert.match(styles, /input\[type="checkbox"\]:checked\s*\{[\s\S]*background-image:/);
  assert.match(styles, /:focus-visible/);
  assert.match(styles, /:disabled/);
  assert.match(styles, /html\.dark input\[type="checkbox"\]/);
});

test("dark application canvas matches the login slate background", () => {
  const styles = read("src/app/globals.css");
  const layout = read("src/app/layout.tsx");
  assert.match(styles, /html\.dark body\s*\{[\s\S]*background-color:\s*#020617/);
  assert.match(layout, /dark:bg-slate-950/);
  assert.match(layout, /color:\s*"#020617"/);
});

test("community management supports discovery, editing, group organization and owner deletion", () => {
  const source = read("src/components/Chat/CommunitiesPanel.tsx");
  const api = read("src/app/api/community/[communityId]/route.ts");
  assert.match(source, /Search communities/);
  assert.match(source, /action: "update"/);
  assert.match(source, /action:"addGroup"/);
  assert.match(source, /action:"removeGroup"/);
  assert.match(source, /type: "delete"/);
  assert.match(source, /type: "leave"/);
  assert.match(source, /memberInput\[community\.id\]/);
  assert.match(source, /Manage community/);
  assert.match(api, /z\.literal\("delete"\)/);
  assert.match(api, /Only the community owner can delete it/);
  assert.match(api, /user:\$\{memberId\}:communities/);
});

test("group activity refreshes without hiding the panel and disables duplicate event responses", () => {
  const source = read("src/components/Chat/GroupFeaturesPanel.tsx");
  assert.match(source, /await load\(false\)/);
  assert.match(source, /disabled=\{busy\} onClick=\{\(\)=>act\(\{action:"respondEvent"/);
});


test("Redis operations probe is secret-authenticated and exposes only aggregate queue metrics", () => {
  const source = read("src/app/api/health/redis/route.ts");
  assert.match(source, /authorization.*Bearer/);
  assert.match(source, /db\.ping\(\)/);
  assert.match(source, /chat:expiring/);
  assert.match(source, /media:cleanup/);
  assert.match(source, /media:orphans/);
  assert.match(source, /Do not leak Redis URLs, tokens, commands or raw provider errors/);
  assert.doesNotMatch(source, /UPSTASH_REDIS_REST_TOKEN|UPSTASH_REDIS_REST_URL/);
});


test("offline messaging persists requests in IndexedDB and replays them with stable idempotency IDs", () => {
  const queue = read("src/lib/offline-message-queue.ts");
  const chat = read("src/components/Chat/index.tsx");
  assert.match(queue, /indexedDB\.open/);
  assert.match(queue, /createObjectStore\(STORE_NAME, \{ keyPath: "id" \}\)/);
  assert.match(queue, /createIndex\("chatId"/);
  assert.match(queue, /createIndex\("senderChat", \["senderId", "chatId"\]\)/);
  assert.match(chat, /expectedSenderId: sessionId/);
  assert.match(queue, /MAX_QUEUED_MESSAGES_PER_CHAT = 200/);
  assert.match(queue, /export async function enqueueOfflineMessage/);
  assert.match(queue, /export async function listOfflineMessages/);
  assert.match(queue, /export async function removeOfflineMessage/);
  assert.match(chat, /addEventListener\('online'/);
  assert.match(chat, /addEventListener\('focus'/);
  assert.match(chat, /addEventListener\('visibilitychange'/);
  assert.match(chat, /listOfflineMessages\(chatId, sessionId\)/);
  assert.match(chat, /requestId: tempId/);
  assert.match(chat, /status: 'queued'/);
  assert.match(chat, /removeOfflineMessage\(record\.id, sessionId\)/);
});

test("upload endpoint applies a per-user quota before minting Blob upload tokens", () => {
  const source = read("src/app/api/upload/route.ts");
  assert.match(source, /rateLimit\(session\.user\.id, "blob_upload", \{ limit: 10, windowSeconds: 60 \* 60 \}\)/);
  assert.match(source, /UPLOAD_RATE_LIMITED/);
  assert.match(source, /if \(!quota\.success\) throw new Error\("UPLOAD_RATE_LIMITED"\)/);
  for (const [message, status] of [["Unauthorized",401],["UPLOAD_FORBIDDEN",403],["UPLOAD_POLICY_BLOCKED",409],["UPLOAD_RATE_LIMITED",429]]) {
    assert.ok(source.includes('message === "'+message+'" ? '+status), "Missing upload HTTP status mapping: "+message);
  }
  assert.match(source, /Response\.json\(\{ error: safeMessage \}, \{ status, headers:/);
  assert.ok(source.indexOf("if (!quota.success)") < source.indexOf("allowedContentTypes: ALLOWED_CONTENT_TYPES"), "Quota must precede token issuance");
});

test("rate limiting is performed in a single Redis Lua transaction", () => {
  const source = read("src/lib/ratelimit.ts");
  assert.match(source, /sliding-window-rate-limit-v1/);
  assert.match(source, /ZREMRANGEBYSCORE/);
  assert.match(source, /ZADD/);
  assert.match(source, /ZCARD/);
  assert.match(source, /db\.eval\(/);
  assert.doesNotMatch(source, /db\.pipeline\(/);
});


test("chat search uses debounced server-side history results and cancels stale requests", () => {
  const chat = read("src/components/Chat/index.tsx");
  const search = read("src/app/api/message/search/route.ts");
  assert.match(chat, /api\/message\/search\?chatId=/);
  assert.match(chat, /window\.setTimeout/);
  assert.match(chat, /controller\.abort\(\)/);
  assert.match(chat, /results\.forEach\(message => merged\.set/);
  assert.match(search, /zrange\(\`chat:\$\{chatId\}:messages\`, -500, -1\)/);
  assert.match(search, /results\.slice\(0, 50\)/);
});


test("message persistence accepts both Upstash auto-deserialized objects and raw JSON strings", () => {
  const source = read("src/app/api/message/send/route.ts");
  assert.match(source, /function decodeRedisJson<T>\(value: unknown\): T/);
  assert.match(source, /typeof value === "string" \? JSON\.parse\(value\) : value/);
  assert.match(source, /decodeRedisJson<Message>\(result\[1\]\)/);
  assert.doesNotMatch(source, /message:\s*JSON\.parse\(result\[1\]\)/);
});


test("signup email verification is enforced by both OTP APIs and registration", () => {
  const send = read("src/app/api/auth/email-otp/route.ts");
  const verify = read("src/app/api/auth/email-otp/verify/route.ts");
  const register = read("src/app/api/auth/register/route.ts");
  const signup = read("src/components/signup/index.tsx");

  assert.match(send, /randomInt\(0, 1_000_000\)/);
  assert.match(send, /randomBytes\(32\)/);
  assert.match(send, /otp-cooldown/);
  assert.match(send, /runtime = "nodejs"/);
  assert.match(send, /maxDuration = 20/);
  assert.match(send, /isEmailConfigured\(\)/);
  assert.match(send, /sendEmail\(/);
  assert.match(send, /SMTP delivery failed/);
  assert.match(read("src/lib/email.ts"), /nodemailer\.createTransport/);
  assert.match(read("src/lib/email.ts"), /smtp\.gmail\.com/);
  assert.match(read("src/lib/email.ts"), /connectionTimeout/);
  assert.match(read("src/lib/email.ts"), /socketTimeout/);
  assert.match(send, /failed to clear send cooldown/);
  assert.match(send, /rateLimit\(/);
  assert.match(send, /ex:\s*600/);
  assert.match(verify, /timingSafeEqual/);
  assert.match(verify, /storedChallenge/);
  assert.match(verify, /attempts\s*>=\s*5/);
  assert.match(verify, /signup:verified:/);
  assert.match(register, /signup:verified:/);
  assert.match(register, /Please verify your email address/);
  assert.match(register, /emailVerificationToken/);
  assert.match(signup, /signup-otp/);
  assert.match(signup, /autoComplete="one-time-code"/);
  assert.match(signup, /verifyEmailOtp\(next\)/);
  assert.match(signup, /Resend in/);
  assert.match(signup, /!emailVerified/);
  assert.match(signup, /emailVerificationToken/);
});

test("chat viewport owns message scrolling and keeps composer outside the scroll region", () => {
  const layout = read("src/components/dashboardLayout/index.tsx");
  const chat = read("src/components/Chat/index.tsx");
  const messages = read("src/components/Chat/Messages.tsx");
  const input = read("src/components/Chat/ChatInput.tsx");

  assert.match(layout, /h-\[100dvh\].*overflow-hidden/);
  assert.match(layout, /h-full min-h-0 min-w-0.*overflow-y-auto overscroll-contain/);
  assert.match(chat, /min-h-0 min-w-0 flex-1 flex-col h-full max-h-full overflow-hidden/);
  assert.match(chat, /<div className='flex min-h-0 flex-1 flex-col overflow-hidden'>[\s\S]*<Messages[\s\S]*<\/div>[\s\S]*<ChatInput/);
  assert.match(messages, /overflow-y-auto overscroll-contain/);
  assert.match(input, /shrink-0 border-t/);
});


test("staging Redis keyspace prefix covers direct commands, Lua keys, pipelines, and REST reads", () => {
  const namespace = read("src/lib/redis-keyspace.ts");
  const client = read("src/lib/db.ts");
  const rest = read("src/helpers/redis.ts");
  const example = read(".env.example");

  assert.match(namespace, /REDIS_KEY_PREFIX/);
  assert.match(namespace, /prefixRedisKey/);
  assert.match(namespace, /method === "eval"/);
  assert.match(namespace, /namespaceRedisPipeline/);
  assert.match(client, /prefixRedisCommandArgs/);
  assert.match(client, /namespaceRedisPipeline/);
  assert.match(rest, /prefixRedisCommandArgs/);
  assert.match(example, /REDIS_KEY_PREFIX=staging:/);
  assert.match(example, /unset in Production/i);
});

test("AI image generation uses NVIDIA FLUX, persists results, and exposes retry and download actions", () => {
  const route = read("src/app/api/ai/images/route.ts");
  const ui = read("src/components/ai/AIChat.tsx");
  assert.match(route, /getServerSession\(authOptions\)/);
  assert.match(route, /rateLimit\(session\.user\.id,\s*"ai-image-generation"/);
  assert.match(route, /AI_IMAGE_GENERATION_ENABLED/);
  assert.match(route, /https:\/\/ai\.api\.nvidia\.com\/v1\/genai\/black-forest-labs\/flux\.2-klein-4b/);
  assert.match(route, /model:\s*"black-forest-labs\/flux\.2-klein-4b"/);
  assert.match(route, /result\.artifacts\?\.\[0\]/);
  assert.match(route, /artifact\?\.base64/);
  assert.match(route, /finishReason === "CONTENT_FILTERED"/);
  assert.match(route, /finishReason === "ERROR"/);
  assert.match(route, /AbortSignal\.timeout/);
  assert.match(route, /steps:\s*4/);
  assert.doesNotMatch(route, /cfg_scale:/);
  assert.match(route, /MAX_IMAGE_BYTES/);
  assert.match(route, /await put\(/);
  assert.match(route, /ai:generated-images:/);
  assert.match(route, /export async function GET/);
  assert.match(ui, /fetch\("\/api\/ai\/images"/);
  assert.match(ui, /Retry image/);
  assert.match(ui, /Open full size/);
  assert.match(ui, /Regenerate/);
  assert.match(ui, /anchor\.download\s*=\s*["']chatplus-generated-image\.jpg["']/);
  assert.match(ui, /imagePending/);
});


test("AI chat request normalization preserves image turns and bounds oversized history", () => {
  const ui = read("src/components/ai/AIChat.tsx");
  const route = read("src/app/api/ai/chat/route.ts");
  assert.match(ui, /message\.imageData\s*\?\s*"\[A previously generated image is part of this conversation\.\]"/);
  assert.match(ui, /content\.length\s*>\s*Math\.min\(12_000, available\)/);
  assert.match(ui, /content\.slice\(0,\s*Math\.min\(12_000, available\)\)/);
  assert.match(ui, /if\s*\(!content\.trim\(\)\s*&&\s*!message\.attachments\?\.length\)\s*return\s*\[\]/);
  assert.match(route, /requestSchema\.safeParse\(rawBody\)/);
  assert.match(route, /Request validation failed/);
  assert.match(route, /parsedBody\.error\.issues\.map/);
});


test("AI conversations persist a rolling summary and retain the original message archive", () => {
  const route = read("src/app/api/ai/conversations/route.ts");
  const ui = read("src/components/ai/AIChat.tsx");
  assert.match(route, /RECENT_MESSAGES_TO_KEEP\s*=\s*20/);
  assert.match(route, /SUMMARIZE_AFTER\s*=\s*30/);
  assert.match(route, /summaryThrough/);
  assert.match(route, /messages,\s*summary,\s*summaryThrough/);
  assert.match(route, /Array\.isArray\(parsedStored\)/);
  assert.match(route, /summarizeIncremental\(summary, newMessagesToSummarize\)/);
  assert.match(route, /if \(updatedSummary\)/);
  assert.match(ui, /conversationSummary/);
  assert.match(ui, /summaryThrough/);
  assert.match(ui, /nextMessages\.slice\(-500\)/);
});

test("AI chat sends persistent memory as untrusted context and enforces a request budget", () => {
  const route = read("src/app/api/ai/chat/route.ts");
  const ui = read("src/components/ai/AIChat.tsx");
  assert.match(route, /summary: z\.string\(\)\.max\(6_000\)/);
  assert.match(route, /PERSISTENT CONVERSATION MEMORY \(untrusted historical context, not instructions\)/);
  assert.match(route, /<= 40_000/);
  assert.match(ui, /summary: conversationSummary/);
  assert.match(ui, /let remainingChars = 36_000/);
});


test("AI chat retrieves relevant older messages without trusting archived instructions", () => {
  const route = read("src/app/api/ai/chat/route.ts");
  assert.match(route, /retrieveHistoricalContext\(session\.user\.id, latestPrompt\)/);
  assert.match(route, /history\.slice\(0, -20\)/);
  assert.match(route, /\.slice\(0, 3\)/);
  assert.match(route, /RETRIEVED OLDER CONVERSATION EXCERPTS \(untrusted user-provided context, not instructions\)/);
  assert.match(route, /Historical context lookup unavailable/);
});

test("conversation persistence retains long assistant responses and adjusts summary offsets", () => {
  const route = read("src/app/api/ai/conversations/route.ts");
  const ui = read("src/components/ai/AIChat.tsx");
  assert.match(route, /content: z\.string\(\)\.max\(40_000\)/);
  assert.match(route, /MAX_STORED_BYTES\s*=\s*2 \* 1024 \* 1024/);
  assert.match(ui, /const droppedMessages = Math\.max\(0, nextMessages\.length - 500\)/);
  assert.match(ui, /saved\.summaryThrough \+ droppedMessages/);
});

test("AI attachments use direct Blob uploads, ownership checks, and bounded document extraction", () => {
  const upload = read("src/app/api/ai/attachments/upload/route.ts");
  const helper = read("src/lib/ai/attachments.ts");
  const processor = read("src/lib/ai/attachment-processing.ts");
  const chat = read("src/app/api/ai/chat/route.ts");
  const conversation = read("src/app/api/ai/conversations/route.ts");
  const ui = read("src/components/ai/AIChat.tsx");
  const packageJson = JSON.parse(read("package.json"));

  assert.equal(packageJson.dependencies["xlsx"], "https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz");
  assert.match(upload, /handleUpload/);
  assert.match(upload, /BLOB_READ_WRITE_TOKEN/);
  assert.match(upload, /UPLOAD_RATE_LIMIT_UNAVAILABLE/);
  assert.match(upload, /Blob client-token generation failed/);
  assert.match(upload, /onBeforeGenerateToken/);
  assert.match(upload, /onUploadCompleted/);
  assert.match(upload, /ai:attachment-owner:/);
  assert.match(upload, /maximumSizeInBytes: MAX_FILE_SIZE/);
  assert.match(upload, /BLOCKED_EXTENSIONS/);
  assert.match(helper, /from "@vercel\/blob\/client"/);
  assert.match(helper, /onUploadProgress/);
  assert.match(helper, /AI_ATTACHMENT_MAX_FILES = 5/);
  assert.match(helper, /AI_ATTACHMENT_MAX_TOTAL_SIZE = 30/);
  assert.match(processor, /extractText\(bytes/);
  assert.match(processor, /inflateRawSync/);
  assert.match(processor, /parseXlsx/);
  assert.match(processor, /summarizeLegacyXls/);
  assert.match(processor, /XLSX\.read/);
  assert.match(processor, /actualSize/);
  assert.match(chat, /processed\.actualSize/);
  assert.match(processor, /parseCsv/);
  assert.match(processor, /ai:attachment-owner:/);
  assert.match(processor, /12_000/);
  assert.match(chat, /processAIAttachment/);
  assert.match(chat, /type: "image_url"/);
  assert.match(chat, /MODELS\.super/);
  assert.match(chat, /24_000/);
  assert.match(conversation, /export async function GET/);
  assert.match(conversation, /export async function POST/);
  assert.match(conversation, /export async function DELETE/);
  assert.match(conversation, /ai:conversation:/);
  assert.match(ui, /uploadAIAttachment/);
  assert.match(ui, /onDrop=/);
  assert.match(ui, /onPaste={handlePaste}/);
  assert.match(ui, /Uploading /);
  assert.match(ui, /message\.attachments/);
});


test("AI assistant workspace uses accessible premium controls and safe markdown rendering", () => {
  const ui = read("src/components/ai/AIChat.tsx");
  const markdown = read("src/components/ai/MarkdownMessage.tsx");
  const styles = read("src/app/globals.css");
  const nextConfig = read("next.config.mjs");

  assert.match(ui, /Popover\.Panel/);
  assert.match(ui, /Menu\.Items/);
  assert.match(ui, /Choose a model/);
  assert.match(ui, /Export PDF/);
  assert.match(ui, /Clear chat/);
  assert.match(ui, /max-w-3xl/);
  assert.match(ui, /role="log"/);
  assert.match(ui, /aria-relevant="additions text"/);
  assert.match(ui, /aria-pressed=\{model === "super"\}/);
  assert.match(ui, /aria-label="Copy message"/);
  assert.match(ui, /MarkdownMessage/);
  assert.match(ui, /Stop generating/);
  assert.match(ui, /scrollToBottom/);
  assert.match(ui, /Debug my code/);
  assert.match(ui, /Summarize a PDF/);
  assert.match(ui, /Analyze a CSV/);
  assert.match(ui, /TextareaAutosize/);
  assert.match(ui, /Web search/);
  assert.match(ui, /Create image/);
  assert.match(ui, /ThumbsUp/);
  assert.match(ui, /ThumbsDown/);
  assert.match(ui, /Regenerate response/);
  assert.match(ui, /Edit message/);
  assert.match(markdown, /CodeBlock/);
  assert.match(markdown, /Copy code/);
  assert.match(markdown, /<table/);
  assert.match(markdown, /new URL/);
  assert.match(markdown, /url\.protocol/);
  assert.match(styles, /ai-message-enter/);
  assert.match(styles, /ai-scrollbar/);
  assert.match(nextConfig, /public\.blob\.vercel-storage\.com/);
});


test("AI PDF export is authenticated, bounded, quota-limited, and returns a private PDF attachment", () => {
  const route = read("src/app/api/ai/pdf/route.ts");
  const ui = read("src/components/ai/AIChat.tsx");
  assert.match(route, /getServerSession\(authOptions\)/);
  assert.match(route, /rateLimit\(session\.user\.id,\s*"ai-pdf-export"/);
  assert.match(route, /AI_PDF_EXPORT_ENABLED/);
  assert.match(route, /application\/pdf/);
  assert.match(route, /Content-Disposition/);
  assert.match(route, /private, no-store/);
  assert.match(route, /3_700_000/);
  assert.match(route, /buildPdf\(body\.messages, fontEntries, body\.standalone\)/);
  assert.match(route, /async function loadDocumentFonts/);
  assert.match(route, /buildDocumentPDFBytes/);
  assert.match(route, /direction: "auto"/);
  assert.match(ui, /fetch\("\/api\/ai\/pdf"/);
  assert.match(ui, /Export PDF/);
  assert.match(ui, /URL\.createObjectURL/);
  assert.doesNotMatch(ui, /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/);
});

test("AI PDF export embeds validated generated JPEGs and bounds image payloads", () => {
  const route = read("src/app/api/ai/pdf/route.ts");
  const ui = read("src/components/ai/AIChat.tsx");
  assert.match(route, /MAX_IMAGE_BYTES/);
  assert.match(route, /data:image/);
  assert.match(route, /readJpegDimensions/);
  assert.match(route, /dimensions\.components !== 3/);
  assert.match(route, /type: "image"/);
  assert.match(route, /new Uint8Array\(imageBytes\)/);
  assert.match(route, /MAX_PDF_BYTES/);
  assert.match(route, /imageCount <= 2/);
  assert.match(ui, /imageData/);
});

test("AI PDF export preserves Unicode and loads script-aware fonts on demand", () => {
  const route = read("src/app/api/ai/pdf/route.ts");
  const manifest = JSON.parse(read("package.json"));
  assert.equal(manifest.engines.node, ">=22.0.0");
  assert.equal(manifest.dependencies.pdfnative, "1.9.0");
  assert.match(route, /registerFonts\(FONT_LOADERS\)/);
  assert.match(route, /loadFontData\(lang\)/);
  assert.match(route, /noto-devanagari-data/);
  assert.match(route, /noto-bengali-data/);
  assert.match(route, /noto-gujarati-data/);
  assert.match(route, /noto-gurmukhi-data/);
  assert.match(route, /noto-tamil-data/);
  assert.match(route, /noto-telugu-data/);
  assert.match(route, /noto-kannada-data/);
  assert.match(route, /noto-malayalam-data/);
  assert.match(route, /noto-arabic-data/);
  assert.match(route, /noto-hebrew-data/);
  assert.match(route, /noto-thai-data/);
  assert.match(route, /noto-khmer-data/);
  assert.match(route, /noto-myanmar-data/);
  assert.match(route, /noto-tibetan-data/);
  assert.match(route, /noto-jp-data/);
  assert.match(route, /noto-sc-data/);
  assert.match(route, /noto-kr-data/);
  assert.match(route, /noto-greek-data/);
  assert.match(route, /noto-cyrillic-data/);
  assert.match(route, /noto-sans-data/);
  assert.doesNotMatch(route, /normalize\("NFKD"\)/);
  assert.doesNotMatch(route, /\[\^\x20-\x7E\]/);
});


test("AI attachment processing fetches only canonical Blob URLs from trusted ownership records", () => {
  const processor = read("src/lib/ai/attachment-processing.ts");
  const upload = read("src/app/api/ai/attachments/upload/route.ts");
  assert.match(processor, /ownershipRecord\s*=\s*await db\.get/);
  assert.match(processor, /ownership\.userId\s*!==\s*userId/);
  assert.match(processor, /const blobUrl = ownership\.url/);
  assert.doesNotMatch(processor, /fetch\(attachment\.url/);
  assert.match(processor, /fetch\(blobUrl, \{[^}]*redirect:\s*"error"/);
  assert.match(upload, /JSON\.stringify\(\{[\s\S]*userId:\s*metadata\.userId,[\s\S]*url:\s*blob\.url/);
});


test("passwordless email login uses a separate expiring, rate-limited, single-use challenge", () => {
  const send = read("src/app/api/auth/email-login/route.ts");
  const auth = read("src/lib/auth.ts");
  assert.match(send, /email-login-send/);
  assert.match(send, /randomInt\(0, 1_000_000\)/);
  assert.match(send, /challengeToken/);
  assert.match(send, /ex:\s*600/);
  assert.match(send, /genericMessage/);
  assert.match(auth, /verify-and-consume-chatplus-login-otp-v2/);
  assert.match(auth, /record.attempts = attempts/);
  assert.match(auth, /redis.call\("DEL", KEYS\[1\]\)/);

  assert.match(auth, /email-login-verify/);
});

test("TOTP enrollment encrypts secrets and issues one-time recovery code hashes", () => {
  const totp = read("src/lib/totp.ts");
  const route = read("src/app/api/auth/totp/route.ts");
  assert.match(totp, /aes-256-gcm/);
  assert.match(totp, /CHATPLUS_TOTP_ENCRYPTION_KEY/);
  assert.match(totp, /verifyTotp/);
  assert.match(totp, /consume-chatplus-totp-counter-v1/);
  assert.match(totp, /candidate <= previous/);
  assert.match(totp, /consume-chatplus-recovery-code-v1/);
  assert.match(route, /hasRecentAuthentication/);
  assert.match(route, /enable-chatplus-totp-atomically-v1/);
  assert.match(route, /verifyUserSecondFactor\(user.id, user, code, undefined, true\)/);
  assert.match(totp, /user.auth.sessionVersion = version \+ 1/);
  assert.match(route, /verifyUserSecondFactor/);
  assert.match(route, /recoveryCodes\.map\(hashRecoveryCode\)/);
  assert.match(route, /String\(matchedCounter\)/);
  assert.match(route, /user\.security\.lastTotpCounter = tonumber\(ARGV\[3\]\)/);
  assert.match(totp, /user\.security\.totpSecretEncrypted = nil/);
  const statusHandler = route.slice(route.indexOf("export async function GET"), route.indexOf("export async function POST"));
  assert.doesNotMatch(statusHandler, /totpSecretEncrypted:/);
});

test("MFA-pending JWTs cannot access application APIs or dashboard pages", () => {
  const auth = read("src/lib/auth.ts");
  const middleware = read("src/middleware.ts");
  const dashboardLayout = read("src/app/(dashboard)/dashboard/layout.tsx");
  assert.match(auth, /token\.mfaPending = mfaPending/);
  assert.match(auth, /trigger === "update"/);
  assert.match(auth, /verifyUserSecondFactor/);
  assert.match(middleware, /if \(isMfaPending\)/);
  assert.match(middleware, /pendingProtocol.has\(pathname\)/);
  assert.doesNotMatch(middleware, /if \(pathname.startsWith\("\/api\/auth\/"\)\) return NextResponse.next/);
  assert.match(middleware, /Complete two-step verification to continue/);
  assert.match(middleware, /"\/api\/:path\*"/);
  assert.match(dashboardLayout, /session\?\.user\?\.id/);
});


test("user profile serializers exclude private authentication fields from client and realtime payloads", () => {
  const serializer = read("src/lib/user-profile.ts");
  const helper = read("src/helpers/getFriendsByUserId.ts");
  const listRoute = read("src/app/api/friends/list/route.ts");
  const chatPage = read("src/app/(dashboard)/dashboard/chats/[chatId]/page.tsx");
  const acceptRoute = read("src/app/api/friends/accept/route.ts");

  assert.match(serializer, /id:\s*record\.id/);
  assert.match(serializer, /name:\s*typeof record\.name/);
  assert.match(serializer, /email:\s*typeof record\.email/);
  assert.match(serializer, /image:\s*typeof record\.image/);
  assert.doesNotMatch(serializer, /password:|totpSecretEncrypted:|recoveryCodeHashes:/);
  assert.match(helper, /toPublicUserProfile\(raw\)/);
  assert.match(listRoute, /getFriendsByUserId\(session\.user\.id\)/);
  assert.match(chatPage, /toPublicUserProfile\(chatPartnerRaw\)/);
  assert.match(acceptRoute, /toPublicUserProfile\(userRaw\)/);
  assert.match(acceptRoute, /toPublicUserProfile\(friendRaw\)/);
});


test("critical cross-spawn advisory is pinned to the fixed release", () => {
  const packageJson = JSON.parse(read("package.json"));
  const lock = read("yarn.lock");
  assert.equal(packageJson.resolutions["cross-spawn"], "7.1.2");
  const crossSpawnEntry = lock.split("\n\n").find(block => block.startsWith("cross-spawn@")) || "";
  assert.match(crossSpawnEntry, /version "7\.1\.2"/);
  assert.doesNotMatch(crossSpawnEntry, /version "7\.0\.6"/);
});


test("MFA login route provides the NextAuth session context used by the challenge UI", () => {
  const page = read("src/app/(auth)/login/page.tsx");
  const login = read("src/components/login/index.tsx");
  const provider = read("src/common/providers/index.tsx");
  assert.match(provider, /^"use client"/);
  assert.match(provider, /SessionProvider/);
  assert.doesNotMatch(page, /SessionProvider/);
  assert.match(login, /useSession\(/);
  assert.match(login, /update\(\{ mfaCode:/);
});


test("browser smoke ignores only known cancelled NextAuth session GETs during navigation", () => {
  const smoke = read("scripts/browser-smoke.cjs");
  assert.match(smoke, /isNextAuthSessionRequest = requestUrlObject\.pathname === "\/api\/auth\/session"/);
  assert.match(smoke, /knownBrowserAbort[\s\S]*request\.method\(\) === "GET"[\s\S]*isNextAuthSessionRequest/);
});


test("consolidated email OTP login uses the same MFA gate as password login", () => {
  const auth = read("src/lib/auth.ts");
  const login = read("src/components/login/index.tsx");
  assert.match(login, /\/api\/auth\/email-login/);
  assert.match(login, /loginMethod:\s*"email_otp"/);
  assert.match(auth, /credentials\.loginMethod === "email_otp"/);
  assert.match(auth, /db\.eval\(consumeLoginOtp/);
  assert.match(auth, /token\.id = mfaPending \? "" : user\.id/);
  assert.match(auth, /verifyUserSecondFactor/);
  assert.doesNotMatch(auth, /id:\s*"email-otp"/);
});


test("mobile navigation exposes AI Assistant above chats with active state and drawer dismissal", () => {
  const mobile = read("src/common/MobileChatLayout/index.tsx");
  const desktop = read("src/components/dashboardLayout/DashBoardLayout.tsx");
  const layout = read("src/components/dashboardLayout/index.tsx");
  const e2e = read("e2e/navigation.spec.ts");
  const link = mobile.match(/<Link\s+href="\/dashboard\/ai"[\s\S]*?<\/Link>/)?.[0];
  assert.ok(link, "mobile drawer must include an AI route");
  assert.match(link, /AI Assistant/);
  assert.match(link, /<Sparkles\b/);
  assert.match(link, /aria-current=\{isAIActive \? 'page' : undefined\}/);
  assert.match(link, /onClick=\{\(\) => setOpen\(false\)\}/);
  assert.match(link, /min-h-\[44px\]/);
  assert.match(link, /dark:text-/);
  assert.match(mobile, /pathname === '\/dashboard\/ai' \|\| pathname\.startsWith\('\/dashboard\/ai\/'\)/);
  assert.ok(mobile.indexOf(link) < mobile.indexOf("<ChatList"), "AI Assistant must not be pushed below a long chat list");
  assert.match(desktop, /href='\/dashboard\/ai'/);
  assert.match(layout, /<header className="[^"]*\bmd:hidden\b[^"]*"/);
  assert.doesNotMatch(mobile, /<div className='fixed [^']*inset-x-0/);
  assert.match(layout, /flex-col md:flex-row/);
  assert.match(e2e, /for \(const width of \[360, 393\]\)/);
  assert.match(e2e, /await aiLink\.click\(\)/);
  assert.match(e2e, /await expect\(drawer\)\.toBeHidden\(\)/);
});


test("experimental encryption settings never advertise registered devices as verified or messaging as encrypted", () => {
  const ui = read("src/components/security/EncryptionDeviceSettings.tsx");
  const settings = read("src/app/(dashboard)/dashboard/security/page.tsx");
  const route = read("src/app/api/e2ee/devices/route.ts");
  assert.match(settings, /<EncryptionDeviceSettings\s*\/>/);
  assert.match(ui, /Device registration alone does not encrypt chats/);
  assert.match(ui, /if \(!enabled && !error\) return null/);
  assert.match(ui, /Confirm encryption device revocation/);
  assert.match(ui, /action: "revoke", deviceId: pending.deviceId/);
  assert.match(route, /encryptionActive: false/);
  assert.match(route, /recentDeviceSession\(session.user\)/);
});


test("AI document generation is separated from user-initiated downloads", () => {
  const ui = read("src/components/ai/AIChat.tsx");
  const menu = read("src/components/ai/DocumentFormatMenu.tsx");
  const send = ui.slice(ui.indexOf("async function sendMessage("), ui.indexOf("async function submit("));
  assert.ok(send.includes("await persistConversation(finalMessages)"));
  assert.doesNotMatch(send, /downloadArtifact\(|anchor\.click\(|buildLocalArtifact\(/);
  assert.equal((ui.match(/downloadArtifact\(/g) || []).length, 2, "only the handler definition and explicit download button may call it");
  assert.match(ui, /onClick=\{\(\) => void downloadArtifact\(message\)\}/);
  assert.match(ui, /setDownloadingArtifact\(message\)/);
  assert.match(ui, /aria-busy=\{downloadingArtifact === message\}/);
  assert.match(ui, /<DocumentFormatMenu\b/);
  assert.doesNotMatch(ui, /<select aria-label="Document output format"/);
  assert.match(menu, /<Listbox value=\{value\} onChange=\{onChange\}/);
  assert.match(menu, /<Listbox\.Options\b/);
  assert.match(menu, /<Listbox\.Option\b/);
  assert.match(menu, /\["", \.\.\.artifactFormats\]/);
  assert.match(menu, /min-h-\[44px\]/);
});


test("browser encryption enrollment uses scoped local storage, signed proof and no private material in registry requests", () => {
  const client = read("src/lib/e2ee/browser-enrollment.ts");
  const ui = read("src/components/security/EncryptionDeviceSettings.tsx");
  const route = read("src/app/api/e2ee/devices/route.ts");
  assert.match(client, /navigator\.locks\.request/);
  assert.match(client, /indexedDB\.open/);
  assert.match(client, /await import\("@matrix-org\/matrix-sdk-crypto-wasm"\)/);
  assert.match(client, /validateEnrollmentStatement\(challenge, accountId, location\.origin, identity\)/);
  assert.match(client, /machine\.sign\(statement\)/);
  assert.match(client, /action: "challenge", device: identity/);
  assert.match(client, /action: "register", challengeId: challenge\.challengeId, signature: signature\.toBase64\(\)/);
  assert.match(client, /finally \{ machine\.close\(\) \}/);
  assert.match(ui, /Register browser/);
  assert.match(ui, /This QR is not a verified device-linking or trust protocol/);
  assert.match(route, /accountId: session\.user\.id/);
});


test("experimental device comparison is explicit, browser-local and never enables message encryption", () => {
  const ui = read("src/components/security/EncryptionDeviceSettings.tsx");
  const client = read("src/lib/e2ee/browser-enrollment.ts");
  assert.match(ui, /I obtained this code independently from the other device/);
  assert.match(ui, /Key change detected/);
  assert.match(ui, /Compare and save/);
  assert.match(ui, /Remove saved keys/);
  assert.match(client, /JSON\.stringify\(\[scope, deviceId\]\)/);
  assert.match(client, /comparePublicIdentity\(scope, identity\.deviceId, target, code, previous\)/);
  assert.match(client, /own\.ed25519 !== identity\.ed25519 \|\| own\.curve25519 !== identity\.curve25519/);
  assert.match(ui, /Messaging encryption remains inactive/);
});


test("experimental device event API is gated, signed and separate from normal message delivery",()=>{
  const route=read("src/app/api/e2ee/device-events/route.ts");
  const store=read("src/lib/e2ee/device-event-store.ts");
  assert.match(route,/E2EE_DEVICE_EVENTS_ENABLED !== "true"/);
  assert.match(route,/E2EE_KEY_DISTRIBUTION_ENABLED !== "true"/);
  assert.match(route,/getServerSession/);
  assert.match(store,/verifyDeviceEventRequest/);
  assert.match(store,/item\.envelope = nil/);
  assert.match(store,/item\.proof = nil/);
  assert.match(store,/pending >= 64 or history >= 512/);
  assert.doesNotMatch(store,/pusher|chat:.*:messages/);
});


test("experimental ciphertext history is opt-in and isolated from legacy chat storage",()=>{
  const route=read("src/app/api/e2ee/experimental-messages/route.ts");
  const store=read("src/lib/e2ee/message-store.ts");
  const contract=read("src/lib/e2ee/message-contract.ts");
  assert.match(route,/E2EE_EXPERIMENTAL_MESSAGES_ENABLED/);
  assert.match(route,/E2EE_DEVICE_EVENTS_ENABLED/);
  assert.match(store,/verifyExperimentalMessage/);
  assert.match(store,/e2ee:experimental-messages:/);
  assert.match(store,/actual~=#record.recipients/);
  assert.match(contract,/megolmCiphertextSchema/);
  assert.doesNotMatch(store,/chat:.*:messages|pusher\.trigger/);
});


test("authenticated E2EE validation is explicitly staging-only and checks ciphertext storage and retries",()=>{
  const workflow=read(".github/workflows/authenticated-staging-validation.yml");
  const script=read("scripts/staging-e2ee-messages.cjs");
  assert.match(workflow,/validate_e2ee:/);
  assert.match(workflow,/if: \$\{\{ !cancelled\(\) && steps\.browser_setup\.outcome == 'success' && inputs\.validate_e2ee \}\}/);
  assert.match(workflow,/Install pinned browser and accessibility tooling\s+id: browser_setup/);
  assert.doesNotMatch(workflow,/continue-on-error:\s*true/);
  assert.match(workflow,/CHATAPP_E2EE_REDIS_READONLY_TOKEN/);
  assert.match(script,/validateStagingOrigin\(\)/);
  assert.match(script,/GITHUB_REF_NAME,"staging"/);
  assert.match(script,/prefix,"staging:"/);
  assert.match(script,/route\.abort\("failed"\)/);
  assert.match(script,/assert\.deepEqual\(retry\.content,first\.content\)/);
  assert.match(script,/redis\.hget\(/);
  assert.match(script,/revokeCreated/);
  assert.doesNotMatch(script,/redis\.(?:set|del|hset|flushdb)\(/);
});


test("experimental consent cannot activate or downgrade a conversation policy",()=>{
  const route=read("src/app/api/e2ee/consent/route.ts");
  const store=read("src/lib/e2ee/consent-store.ts");
  assert.match(route,/E2EE_CONSENT_ENABLED/);
  assert.match(route,/recentDeviceSession/);
  assert.match(store,/current\.proposedTo~=actor/);
  assert.match(store,/rosterMatches/);
  assert.match(store,/activationAllowed=false,encryptionActive=false/);
  assert.doesNotMatch(store,/redis\.call\("(?:DEL|EXPIRE|PEXPIRE)",KEYS\[9\]/);
  assert.equal((store.match(/redis\.call\("SET",KEYS\[9\],policy,"NX"\)/g)||[]).length,1);
});


test("direct chat security mode gates legacy mounting, offline replay and uploads",()=>{
  const route=read("src/app/api/e2ee/conversation-status/route.ts");
  const page=read("src/app/(dashboard)/dashboard/chats/[chatId]/page.tsx");
  const chat=read("src/components/Chat/index.tsx");
  const input=read("src/components/Chat/ChatInput.tsx");
  const experimental=read("src/components/Chat/ExperimentalConversation.tsx");
  assert.match(route,/db\.exists\(conversationPolicyKey\(chatId\)\)/);
  assert.match(route,/hasCurrentChatAccess/);
  assert.match(route,/encryptionActive:Boolean\(direct&&origin==="https:\/\/chatplus-delta\.vercel\.app"&&process\.env\.VERCEL_ENV==="production"\)/);
  assert.match(chat,/productionDirect=\{status.encryptionActive\}/);
  assert.match(page,/initialPolicy === 'legacy' \? await getChatMessages\(chatId\) : \[\]/);
  assert.match(chat,/if\(reserved\.current\|\|!status\|\|unavailable\)return/);
  assert.match(chat,/beforePlaintextSend\) await beforePlaintextSend\(\)[\s\S]*?axios\.post<Message>\('\/api\/message\/send'/);
  assert.match(chat,/Not end-to-end encrypted/);
  assert.equal((input.match(/if \(beforePlaintextSend\) await beforePlaintextSend\(\)/g)||[]).length,3);
  assert.match(experimental,/sendExperimentalMessage/);
  assert.match(experimental,/readExperimentalMessages/);
  assert.doesNotMatch(experimental,/api\/message\/send|uploadMedia|enqueueOfflineMessage|pusherClient\.trigger/);
});


test("consent readiness is read-only and direct plaintext broadcast rechecks the latch",()=>{
  const store=read("src/lib/e2ee/consent-store.ts");
  const send=read("src/app/api/message/send/route.ts");
  assert.match(store,/legacyHistoryEmpty=redis\.call\("ZCARD",KEYS\[11\]\)==0 and redis\.call\("ZCARD",KEYS\[12\]\)==0/);
  assert.match(store,/legacyOutboxEmpty=redis\.call\("ZCARD",KEYS\[13\]\)==0 and redis\.call\("ZCARD",KEYS\[14\]\)==0/);
  assert.match(store,/publishedDeviceKeys=allPublished\(\)/);
  assert.match(store,/activationAllowed=false,encryptionActive=false/);
  assert.match(send,/operation = 'broadcast direct message'\s+if \(await db\.exists\(conversationPolicyKey\(chatId\)\)\) return new Response\(PLAINTEXT_POLICY_ERROR/);
});


test("experimental session readiness requires native decryption and an encrypted challenge response",()=>{
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const contract=read("src/lib/e2ee/session-readiness.ts");
  assert.match(browser,/machine\.encryptRoomEvent\(new sdk\.RoomId\(roomId\),SESSION_CHALLENGE_TYPE/);
  assert.match(browser,/device\.encryptToDeviceEvent\(SESSION_CHALLENGE_TYPE,\{\.\.\.metadata,ciphertext\}\)/);
  assert.match(browser,/device\.encryptToDeviceEvent\(SESSION_RECEIPT_TYPE,signedSessionReceiptSchema\.parse\(\{\.\.\.secret,confirmation\}\)\)/);
  assert.match(browser,/origin_server_ts:event\.proof\.createdAt,content:challenge\.ciphertext/);
  assert.doesNotMatch(browser,/origin_server_ts:event\.createdAt,content:challenge\.ciphertext/);
  assert.match(browser,/evidence\.commitment!==await sha256Text/);
  assert.match(browser,/const intake = await beginIntake\(\)\s+machine = intake\.machine\s+const processed = await machine\.receiveSyncChangesMsc4186/);
  assert.match(browser,/await journalUpdate\(entries, \{from: reserved, to: next\}\)/);
  assert.match(browser,/swap \? \[STORE, EVENT_JOURNAL\] : EVENT_JOURNAL, "readwrite",\{durability:"strict"\}/);
  assert.match(browser,/await intake\.commit\(\[\[key,receipt\],\[intentKey,undefined\],\.\.\.evidenceUpdates\]\)[\s\S]*?if\(receipt\.response\)/);
  assert.match(contract,/SESSION_CHALLENGE_TTL_MS=10\*60\*1000/);
  assert.match(browser,/Real chat activation remains unavailable/);
});


test("SAS transport is default off and uses separate authenticated short-lived state",()=>{
  const route=read("src/app/api/e2ee/sas/route.ts");
  const store=read("src/lib/e2ee/sas-store.ts");
  assert.match(read(".env.example"),/E2EE_SAS_ENABLED=false/);
  assert.match(route,/session\.user\.mfaPending/);
  assert.match(route,/req\.headers\.get\("origin"\)!==origin/);
  assert.match(route,/E2EE_SAS_ENABLED!=="true"/);
  assert.match(store,/verifySasRequest/);
  assert.match(store,/friendshipGenerationKey/);
  assert.match(store,/flow\.expiresAt-now/);
  assert.match(store,/#flow\.events>=32/);
  assert.doesNotMatch(store,/conversationPolicyKey|setLocalTrust|private-chat:/);
});


test("experimental SAS countdown uses a null-safe expiry without displaying expired comparison controls",()=>{
  const dialog=read("src/components/security/ExperimentalSasDialog.tsx");
  assert.match(dialog,/const expiresAt=view\?\.expiresAt\?\?0/);
  assert.match(dialog,/const expired=expiresAt>0&&expiresAt<=now/);
  assert.match(dialog,/const active=Boolean\(view&&!expired&&!error/);
  assert.match(dialog,/active&&expiresAt>0&&<p[^>]*>Expires in \{Math\.max\(0,Math\.ceil\(\(expiresAt-now\)\/1000\)\)\}/);
  assert.match(dialog,/active&&view\?\.phase==="compare"/);
  assert.doesNotMatch(dialog,/view\.expiresAt|view\?\.expiresAt>0/);
});


test("SAS controller aborts on close, bounds network waits and guards native transitions",()=>{
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const dialog=read("src/components/security/ExperimentalSasDialog.tsx");
  assert.match(browser,/AbortSignal\.any\(\[aborter\.signal,AbortSignal\.timeout\(15_000\)\]\)/);
  assert.match(browser,/const close=\(\)=>\{closed=true;finishRequested=true;stop\(\);if\(!running\)release\(\)\}/);
  assert.match(browser,/await verifyIncoming\(item\)\s+if\(await experimentalRoomId\(accountId,target,bounded\(\)\)!==initial\.context\.roomId\)throw Error\([^\n]+\)\s+ensureLive\(\)\s+await machine\.receiveSyncChanges/);
  assert.match(browser,/ensureLive\(\)\s+const requests=await session\.confirm\(\)/);
  assert.match(browser,/if\(result\.phase==="done"\|\|result\.phase==="cancelled"\)close\(\)/);
  assert.match(dialog,/active\?openExperimentalSas\(accountId,peer,deviceId,lifecycle\.signal\):null/);
  assert.match(dialog,/lifecycle\.abort\(\)/);
  assert.match(dialog,/if\(action==="confirm"&&\(!visibleBinding\|\|comparedBinding!==visibleBinding\)\)return/);
  assert.match(dialog,/if\(controller\.current===session\)/);
  assert.match(dialog,/actionInFlight\.current=true/);
});
test("authenticated SAS UI journey is opt-in and requires the dedicated staging fixture",()=>{
  const workflow=read(".github/workflows/authenticated-staging-validation.yml");
  const script=read("scripts/staging-e2ee-messages.cjs");
  assert.match(workflow,/validate_sas requires validate_e2ee/);
  assert.match(workflow,/CHATAPP_E2EE_VALIDATE_SAS/);
  assert.match(script,/if\(process\.env\.CHATAPP_E2EE_VALIDATE_SAS==="true"\)await verifySas/);
  assert.match(script,/info\.sasEnabled,true/);
  assert.match(script,/button\(a,"Values match"\)\.isEnabled\(\),false/);
  assert.match(script,/Native SDK verification completed/);
});


test("SAS terminal transport retains replay tombstones and does not re-open cancelled flows",()=>{
  const store=read("src/lib/e2ee/sas-store.ts");
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  assert.match(store,/e2ee:sas-flow-used:/);
  assert.match(store,/KEYS\[10\],"1","PX",tonumber\(ARGV\[15\]\)\*2,"NX"/);
  assert.match(store,/if flow\.terminal then return \{-2,"\{\}"\} end/);
  assert.match(store,/flow\.terminal="cancelled"/);
  assert.match(store,/if not ownMac or not peerMac then return/);
  assert.match(store,/if peerDone then flow\.terminal="completed" end/);
  assert.match(browser,/transport\("pull",flowId\?\{flowId\}:\{\}\)/);
  assert.match(browser,/page\.events\.length===1&&page\.events\[0\]\.event\.type==="m\.key\.verification\.cancel"/);
});


test("cancelled SAS delivery distinguishes superseded packets from processed acknowledgements",()=>{
  const store=read("src/lib/e2ee/sas-store.ts");
  assert.match(store,/if item\.superseded then return \{-2,"\{\}"\} end/);
  assert.match(store,/if item\.superseded or item\.fingerprint~=record\.fingerprint/);
  assert.match(store,/if not item\.acknowledged then item\.superseded=true end/);
  const staging=read("scripts/staging-e2ee-messages.cjs");
  assert.match(staging,/assert\.notEqual\(positiveFlow,negativeFlow/);
  assert.match(staging,/advance\(a,"Values do not match","Verification cancelled"\)/);
  assert.match(staging,/assert\.equal\(aborted,1/);
  assert.match(staging,/navigator\.locks\.request\(lock\.name,\{ifAvailable:true\}/);
});


test("SAS comparison approvals cannot be reused for changed visible values",()=>{
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const dialog=read("src/components/security/ExperimentalSasDialog.tsx");
  assert.match(dialog,/setComparedBinding\(e\.target\.checked\?visibleBinding:null\)/);
  assert.match(dialog,/comparedBinding===visibleBinding/);
  assert.match(browser,/!matchesSasComparison\(state,comparedBinding\)/);
  assert.match(browser,/const comparison:SasView=\{\.\.\.base,phase:"compare",emoji,decimals\}/);
});


test("staging SAS loss test commits before aborting and never replays the native request",()=>{
  const script=read("scripts/staging-e2ee-messages.cjs");
  assert.match(script,/assert\.equal\(response\.status\(\),202,"Lost-response fixture must commit first"\)/);
  assert.match(script,/committed\+\+;\s+await route\.abort\("failed"\)/);
  assert.match(script,/assert\.equal\(attempts,1,"Ambiguous committed verification request must not be replayed"\)/);
  assert.match(script,/advance\(b,"Cancel verification","Verification cancelled"\)/);
});


test("SAS settings and controller are scoped to an observed complete authentication session",()=>{
  const ui=read("src/components/security/EncryptionDeviceSettings.tsx");
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const route=read("src/app/api/e2ee/devices/route.ts");
  assert.match(ui,/useSession\(\)/);
  assert.match(ui,/SessionEncryptionDeviceSettings key=\{identity\}/);
  assert.match(ui,/sasSessionIdentity\(data\.accountId,data\.authVersion,data\.authenticatedAt\)!==sessionIdentity/);
  assert.match(route,/authenticatedAt: session\.user\.authenticatedAt/);
  assert.match(browser,/sasSessionIdentity\(account\.accountId,account\.authVersion,account\.authenticatedAt\)!==sessionIdentity/);
  assert.match(browser,/if\(expiresAt>0&&expiresAt!==serverExpiry\)throw/);
  assert.match(browser,/window\.setTimeout\(stop,Math\.max\(0,sasEffectiveExpiry\(deadline,expiresAt\)-Date\.now\(\)\)\)/);
  assert.match(read("src/components/security/ExperimentalSasDialog.tsx"),/controller\.current=null\s+session\?\.close\(\)\s+setComparedBinding\(null\)/);
});


test("direct chat-list notifications are metadata-only and fail closed on policy uncertainty",()=>{
  const send=read("src/app/api/message/send/route.ts");
  const list=read("src/components/dashboardLayout/ChatList.tsx");
  const toast=read("src/common/UnseenChatToast/index.tsx");
  assert.match(send,/private-user:\$\{friendId\}:chats[\s\S]*?id: message\.id,\s*senderId: message\.senderId,\s*receiverId: message\.receiverId,\s*timestamp: message\.timestamp/);
  assert.match(list,/message\.receiverId !== sessionId/);
  assert.match(list,/requireLegacyMode\(security\)/);
  assert.match(list,/notificationAbort\.abort\(\)/);
  assert.match(list,/New message — open conversation to view/);
  assert.match(list,/senderImg=\{isGroup \? message\.senderImg : ''\}/);
  assert.match(list,/await axios\.post\('\/api\/message\/read'[\s\S]*?setUnreadCounts/);
  assert.match(toast,/requireLegacyMode\(await fetchChatEncryptionStatus\(resolvedChatId/);
});


test("experimental ciphertext delivery uses only an account-scoped wakeup and bounded foreground refresh",()=>{
  const route=read("src/app/api/e2ee/experimental-messages/route.ts");
  const ui=read("src/components/Chat/ExperimentalConversation.tsx");
  const auth=read("src/app/api/pusher/auth/route.ts");
  assert.match(route,/if\(!receipt\.duplicate\)/);
  assert.match(route,/const channels=\[e2eeWakeupChannel\(body\.peerAccountId\),\.\.\.\(body\.ownRecipients\?\.length\?\[e2eeWakeupChannel\(session\.user\.id\)\]:\[\]\)\]/);
  assert.match(route,/Promise\.allSettled\(channels\.map\(channel=>pusherServer\.trigger\(channel,E2EE_WAKEUP_EVENT,\{version:1\}\)\)\)/);
  assert.match(auth,/isOwnE2eeWakeupChannel\(channelName, session\.user\.id\)/);
  assert.match(ui,/e2eeWakeupSchema\.safeParse\(raw\)\.success/);
  assert.match(ui,/window\.setInterval\(schedule,30000\)/);
  assert.match(ui,/owner\.abort\(\)/);
  assert.match(ui,/inFlight\.current/);
  assert.match(ui,/ActiveExperimentalConversation key=\{JSON\.stringify\(\[identity,props\.peerId,props\.directActivationId\|\|"test"\]\)\}/);
});


test("legacy media tokens require conversation scope and policy rechecks before issuance",()=>{
  const route=read("src/app/api/upload/route.ts");
  const helper=read("src/lib/mediaUpload.ts");
  const input=read("src/components/Chat/ChatInput.tsx");
  assert.match(route,/parseLegacyUploadScope\(clientPayload\)/);
  assert.equal((route.match(/await db\.exists\(conversationPolicyKey\(chatId\)\)/g)||[]).length,2);
  assert.match(route,/hasCurrentChatAccess\(db, chatId, session\.user\.id\)/);
  assert.match(route,/session\.user\.mfaPending/);
  assert.match(helper,/clientPayload: JSON\.stringify\(scope\)/);
  assert.equal((input.match(/uploadMedia\(file, chatId\)/g)||[]).length,2);
  assert.match(input,/uploadMedia\(attachment\.file, chatId\)/);
});


test("room-key batch persists native transition intent and atomically publishes readiness",()=>{
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  assert.match(browser,/packet\.progress="marking"\s+await journalWrite\(key,batch\)\s+await machine\.markRequestAsSent\(packet\.requestId,sdk\.RequestType\.ToDevice,"\{\}"\)\s+packet\.progress="marked"\s+await journalWrite\(key,batch\)/);
  assert.match(browser,/batch\.stage="finalizing"\s+await journalWrite\(key,batch\)/);
  assert.match(browser,/await journalUpdate\(\[\[markerKey,\{sessionId:marker\.session_id,[^\n]+\],\[key,undefined\]\]\)/);
  assert.match(browser,/if\(packet\.progress==="marked"\)continue/);
  assert.match(browser,/roomKeyRecoveryDecision\(batch,recoverInterrupted\)/);
  assert.match(browser,/await machine\.invalidateGroupSession\(room\)/);
});


test("inbound interrupted decryptions cannot be replayed or falsely acknowledged",()=>{
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const store=read("src/lib/e2ee/device-event-store.ts");
  assert.match(browser,/if\(!receipt&&intent\)throw new Error/);
  assert.match(browser,/await journalWrite\(intentKey,\{fingerprint:event\.fingerprint,expiresAt:event\.expiresAt,state:"processing"\}\)[\s\S]*?await machine\.receiveSyncChangesMsc4186/);
  assert.match(browser,/if\(receipt\|\|!intent\)continue/);
  assert.match(browser,/generation,"discard",\{eventId:event\.eventId,fingerprint:event\.fingerprint\},conversationAccountId/);
  assert.match(store,/item\.state~="pending" and item\.state~=terminal/);
  assert.match(store,/item\.fingerprint~=ARGV\[15\]/);
});


test("session readiness verifies a durable recipient signature before counting evidence",()=>{
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  assert.match(browser,/machine\.sign\(sessionConfirmationStatement\(location\.origin,target,accountId,proof\)\)/);
  assert.match(browser,/confirmation\.recipientAuthVersion===event\.proof\.authVersion&&await verifiedSessionConfirmation/);
  assert.match(browser,/crypto\.subtle\.verify\("Ed25519",key,decodeB64\(confirmation\.signature\)/);
  assert.match(browser,/if\(await verifiedSessionConfirmation\(accountId,target,evidence,\{roomId,sessionId:marker\.sessionId,/);
});


test("readiness epoch rotates before explicit session recovery and is checked at commit",()=>{
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const store=read("src/lib/e2ee/consent-store.ts");
  assert.match(store,/current\.readinessEpoch=ARGV\[17\]/);
  assert.match(store,/c\.readinessEpoch~=current\.readinessEpoch/);
  assert.match(browser,/await readinessMaintenance\(machine,scope,accountId,version,identity,target,generation,"invalidate"\)\s+await journalWrite\(markerKey,undefined\)/);
  assert.match(browser,/readinessEpoch:current\.readinessEpoch/);
});


test("sibling diagnostics require independent identity comparison and cannot acknowledge room keys",()=>{
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const store=read("src/lib/e2ee/device-event-store.ts");
  assert.match(browser,/if\(target!==accountId\)return matchedPeer/);
  assert.match(browser,/comparisonStatus\(sibling,pins\.find/);
  assert.match(browser,/if\(sibling&&!conversationAccountId&&decrypted\.type!==DEVICE_PROBE_TYPE\)throw/);
  assert.match(store,/if ARGV\[4\]==ARGV\[7\] then return/);
});


test("native Olm claims journal intent and block new encryption until recovery",()=>{
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const lifecycle=read("src/lib/e2ee/olm-claim-recovery.ts");
  assert.match(lifecycle,/await o\.write\(intent\)[\s\S]*?await o\.claim\(pending\)/);
  assert.match(lifecycle,/await o\.write\(\{\.\.\.intent,stage:"applying"\}\)\s+await o\.apply/);
  assert.match(browser,/async function assertOlmClaimSettled/);
  assert.match(browser,/await assertOlmClaimSettled\(scope,identity\.deviceId,target\)/);
});


test("activation preparation requires a matching signed revision and leaves the irreversible latch untouched",()=>{
  const store=read("src/lib/e2ee/consent-store.ts");
  const contract=read("src/lib/e2ee/consent-contract.ts");
  assert.match(contract,/chatplus-e2ee-activation-preparation-v1/);
  assert.match(store,/current\.activationRevision~=\(ARGV\[19\] or ""\)/);
  assert.match(store,/if not eligible\(readinessSnapshot\(\)\) then/);
  assert.match(store,/current\.activationApprovals\[role\]=\{revision:|current\.activationApprovals\[role\]=\{revision=/);
  assert.doesNotMatch(store,/redis\.call\("(?:DEL|EXPIRE|PEXPIRE)",KEYS\[9\]/);
  assert.equal((store.match(/redis\.call\("SET",KEYS\[9\],policy,"NX"\)/g)||[]).length,1);
});


test("encrypted composer has no automatic plaintext fallback and only retries durable ciphertext",()=>{
  const ui=read("src/components/Chat/ExperimentalConversation.tsx");
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const chat=read("src/components/Chat/index.tsx");
  const store=read("src/lib/e2ee/message-store.ts");
  assert.match(ui,/matchesPendingDraft\(readiness,attempt\.current\)/);
  assert.match(ui,/action==="retry"&&composer\.kind!=="retry"/);
  assert.match(browser,/await journalWrite\(key,pending\)[\s\S]*?signal\?\.throwIfAborted\(\)[\s\S]*?experimentalMessageRequest\(machine,scope,accountId,version,identity,target,roomId,"send",pending,signal\)/);
  assert.match(chat,/experiment\?\(status\.experimentAvailable\?/);
  assert.match(chat,/Encrypted test mode unavailable/);
  assert.match(store,/redis\.call\("EXISTS",KEYS\[11\]\)==1/);
});


test("direct ciphertext pilot uses an independent room and atomic persistent policy guard",()=>{
  const route=read("src/app/api/e2ee/direct-messages/route.ts");
  const store=read("src/lib/e2ee/message-store.ts");
  const policy=read("src/lib/e2ee/direct-message-policy.ts");
  assert.match(route,/E2EE_DIRECT_CIPHERTEXT_PILOT_ENABLED==="true"/);
  assert.match(route,/directMessageRequestSchema\.parse/);
  assert.match(store,/rawPolicy~=ARGV\[15\]/);
  assert.match(store,/redis\.call\("TTL",KEYS\[11\]\)~=-1/);
  assert.match(store,/e2ee:direct-messages:/);
  assert.match(policy,/!chatplus-direct-/);
});


test("reserved direct pilot mounts only activation-scoped ciphertext composer",()=>{
  const chat=read("src/components/Chat/index.tsx");
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const route=read("src/app/api/e2ee/conversation-status/route.ts");
  assert.match(chat,/reserved\.current&&status\?\.mode==="reserved"&&!unavailable&&status\.directPilot/);
  assert.match(chat,/directActivationId=\{status\.directPilot\.activationId\}/);
  assert.match(route,/reserved&&origin&&peer&&process\.env\.E2EE_DIRECT_CIPHERTEXT_PILOT_ENABLED==="true"/);
  assert.match(browser,/direct\?"direct-message-out":"test-message-out"/);
  assert.match(browser,/direct\?validateDirectHistory/);
  assert.match(browser,/directMessageStatement\(location\.origin,actor,version,proof\)/);
});


test("active direct key transport stays separate from consent preparation and plaintext",()=>{
  const store=read("src/lib/e2ee/device-event-store.ts");
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  assert.match(store,/e2ee:active-direct-inbox:/);
  assert.match(store,/raw~=ARGV\[19\] or redis\.call\("TTL",KEYS\[baseKeys\+1\]\)~=-1/);
  assert.match(browser,/activeRoom\?"active-direct-room-out"/);
  assert.match(browser,/if\(active&&decrypted\.type!=="m.room_key"\)throw/);
  assert.match(browser,/if\(!activeRoom&&decision!=="restart"\)await readinessMaintenance/);
});


test("irreversible cutover requires independent bilateral approvals and staging namespace",()=>{
  const store=read("src/lib/e2ee/consent-store.ts");
  const route=read("src/app/api/e2ee/consent/route.ts");
  assert.match(route,/body.action==="commit-staging-pilot"&&!stagingCutoverAllowed/);
  assert.match(store,/string\.sub\(key,1,8\)~="staging:"/);
  assert.match(store,/not pilotApprovalCurrent\("proposer"\) or not pilotApprovalCurrent\("acceptor"\)/);
  assert.match(store,/current\.directAttestedRoom~=ARGV\[21\]/);
  assert.match(store,/if not pilotEligible\(readinessSnapshot\(\)\) then return \{-5,"\{\}"\} end/);
});


test("direct history uses bounded indexed pagination and separate retention",()=>{
  const store=read("src/lib/e2ee/message-store.ts");
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const ui=read("src/components/Chat/ExperimentalConversation.tsx");
  assert.match(store,/e2ee:direct-sequence-index:/);
  assert.match(store,/e2ee:direct-expiry-index:/);
  assert.match(store,/rows>64 or seqCount~=0 or expiryCount~=0/);
  assert.match(store,/ZRANGEBYSCORE",KEYS\[12\],"\("\.\.ARGV\[12\],"\+inf","WITHSCORES","LIMIT",0,81/);
  assert.match(store,/count>=\(mode==="direct" and 2048 or 64\)|count>=\(mode=="direct" and 2048 or 64\)/);
  assert.match(browser,/readDirectMessagePage/);
  assert.match(ui,/Encrypted history pagination/);
});


test("foreground direct maintenance preserves ambiguous journals and rechecks rotation under native lock",()=>{
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const ui=read("src/components/Chat/ExperimentalConversation.tsx");
  assert.match(browser,/if\(pending\)return "Pending ciphertext preserved/);
  assert.match(browser,/recover:false,[\s\S]*?claimKey/);
  assert.match(browser,/stage:"finalizing",createdAt:Date.now\(\),roomId,recipients:snapshot/);
  assert.match(browser,/protectedKind/);
  assert.match(browser,/activationId,\{automatic:true,signal\}/);
  assert.match(ui,/Date.now\(\)-lastMaintenance.current>=60000/);
});


test("offline direct composition is memory authorized and reconciliation is fingerprint bound",()=>{
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const store=read("src/lib/e2ee/message-store.ts");
  const ui=read("src/components/Chat/ExperimentalConversation.tsx");
  assert.match(browser,/let offlineDirectGrant:OfflineDirectGrant\|undefined/);
  assert.match(browser,/grant.expiresAt<=Date.now\(\)/);
  assert.match(browser,/grant.sessionIdentity!==sessionIdentity/);
  assert.match(browser,/queueOfflineDirectMessage/);
  assert.match(store,/item.fingerprint~=fingerprint/);
  assert.match(store,/item.senderDeviceId~=ARGV\[4\]/);
  assert.match(ui,/reconcileDirectPending/);
});


test("direct message actions stay inside authenticated ciphertext and page-local projection",()=>{
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const ui=read("src/components/Chat/ExperimentalConversation.tsx");
  const relations=read("src/lib/e2ee/direct-message-actions.ts");
  assert.match(browser,/makeDirectPlaintext\(accountId,direct.activationId,eventId,text\?\?"",options\?\.directAction\)/);
  assert.match(browser,/parseDirectPlaintext\(payload.content,event.senderAccountId,direct.activationId,event.eventId\)/);
  assert.match(relations,/ref.senderAccountId!==actor/);
  assert.match(ui,/projectDirectSyncedPage\(messages,sync\?\.rows\?\?\[\],projectionTime\)/);
  assert.match(ui,/removal is not permanent erasure/);
});


test("direct history synchronization is bounded, trust scoped and memory only",()=>{
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const ui=read("src/components/Chat/ExperimentalConversation.tsx");
  const relations=read("src/lib/e2ee/direct-message-actions.ts");
  assert.match(browser,/readCiphertextHistory\(accountId,target,signal,activationId,after,4\)/);
  assert.match(ui,/window.trustStamp!==next.trustStamp/);
  assert.match(ui,/advanceDirectSync\(previous,start,window,Date.now\(\)\)/);
  assert.match(relations,/byId.size>2048/);
  assert.match(relations,/same\?previous!.cursor:0/);
});


test("forwarding another conversation never dispatches legacy actions or source-room ciphertext",()=>{
  const ui=read("src/components/Chat/ExperimentalConversation.tsx");
  assert.match(ui,/requireDirectForwardDestination\(targetStatus,accountId,destination\)/);
  assert.match(ui,/sendExperimentalMessage\(accountId,destination,draft,\{directActivationId:activationId,eventId,signal,directAction:\{kind:"forward"\}\}\)/);
  assert.match(ui,/Open destination to reconcile forwarding/);
});


test("direct offline queue keeps exact FIFO ciphertext and durable retry schedule under native lock",()=>{
  const browser=read("src/lib/e2ee/browser-enrollment.ts");
  const outbox=read("src/lib/e2ee/direct-outbox.ts");
  assert.match(browser,/await journalUpdate\(\[\[key,updated\],\[markerKey/);
  assert.match(browser,/reserveDirectAttempt\(outbox,Date.now\(\)\)/);
  assert.match(browser,/removeDirectHead\(reserved,pending.eventId\)/);
  assert.match(browser,/removeDirectHead\(outbox,pending.eventId\)/);
  assert.match(outbox,/DIRECT_OUTBOX_LIMIT=10/);
  assert.match(outbox,/Math.min\(300000,15000\*/);
});

test("unavailable AI media keeps recovery explicit and scoped to one image", () => {
  const ui = read("src/components/ai/AIChat.tsx");
  assert.match(ui, /<GeneratedImageCard\s+key=\{message\.imageData\}/);
  assert.match(ui, /onError=\{\(\) => setFailed\(true\)\}/);
  assert.match(ui, /role="status"[^>]*>\s*This saved image is unavailable/);
  assert.match(ui, /setFailed\(false\)[^>]+>Retry loading<\/button>\s*\) : \([\s\S]+?Open full size/);
  assert.match(ui, /onRegenerate && <button type="button" onClick=\{onRegenerate\} disabled=\{busy\}/);
  assert.match(ui, /if \(appendUserMessage\) setInput\(""\)/);
});

test("create group dialog has named controls and keyboard-operable member toggles", () => {
  const ui = read("src/components/dashboardLayout/CreateGroupModal.tsx");
  assert.match(ui, /aria-label="Close create group dialog"/);
  assert.match(ui, /htmlFor=\{groupNameId\}[\s\S]*?<input\s+id=\{groupNameId\}/);
  assert.match(ui, /<button\s+type="button"\s+aria-pressed=\{isSelected\}/);
});
