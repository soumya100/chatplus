const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const ts=require("typescript");
const code=ts.transpileModule(fs.readFileSync("src/lib/e2ee/experimental-composer-state.ts","utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const mod={exports:{}};
new Function("require","module","exports",code)(require,mod,mod.exports);
const {experimentalComposerState:state,matchesPendingDraft:matches}=mod.exports;
const identity={deviceId:"own",ed25519:"ed",curve25519:"curve"},peer=[{deviceId:"peer",ed25519:"p",curve25519:"pc"}],siblings=[{deviceId:"sibling",ed25519:"s",curve25519:"sc"}];
const base={identity,peer,siblings,now:1000,retentionMs:1000,marker:{expiresAt:2000,recipients:peer,ownRecipients:siblings}};
const pending={eventId:"pending",createdAt:900,recipients:peer,ownRecipients:siblings,content:{device_id:identity.deviceId,sender_key:identity.curve25519}};
test("fresh composer requires the exact current device roster and unexpired marker",()=>{
  assert.deepEqual(state(base),{kind:"ready"});
  for(const input of [{marker:undefined},{marker:{...base.marker,expiresAt:1000}},{siblings:[]},{peer:[]}])assert.equal(state({...base,...input}).kind,"blocked");
});
test("pending ciphertext is retry-only, even after marker rotation",()=>{
  assert.deepEqual(state({...base,pending,marker:undefined}),{kind:"retry",eventId:"pending"});
  for(const input of [{siblings:[]},{now:1900},{pending:{...pending,content:{...pending.content,sender_key:"changed"}}}])assert.equal(state({...base,pending,...input}).kind,"blocked");
});
test("failed compose can clear only the draft matching its durable ciphertext",()=>{
  const retry=state({...base,pending});
  assert.equal(matches(retry,"pending"),true);
  assert.equal(matches(retry,"different"),false);
  assert.equal(matches(retry,null),false);
  assert.equal(matches(state(base),"pending"),false);
  assert.equal(matches(state({...base,pending,now:1900}),"pending"),false);
});
