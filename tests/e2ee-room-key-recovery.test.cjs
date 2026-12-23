const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const ts=require("typescript");
const moduleFixture={exports:{}};
new Function("module","exports",ts.transpileModule(fs.readFileSync("src/lib/e2ee/room-key-recovery.ts","utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(moduleFixture,moduleFixture.exports);
const {roomKeyRecoveryDecision:decide}=moduleFixture.exports;
const batch=(...progress)=>({version:2,stage:"sending",packets:progress.map(progress=>({progress}))});
test("room-key recovery resumes exact queued ciphertext but never repeats ambiguous native marks",()=>{
  assert.equal(decide(undefined,false),"new");
  assert.equal(decide(undefined,true),"no-recovery");
  for(const b of [batch("queued"),batch("marked","queued"),batch("marked")])assert.equal(decide(b,false),"resume");
  for(const b of [batch("marking"),batch("marked","marking"),{...batch("marked"),stage:"finalizing"},{packets:[{}]},batch(),batch("unknown"),null]) {
    assert.equal(decide(b,false),"blocked");
    assert.equal(decide(b,true),"restart");
  }
  assert.equal(decide(batch("queued"),true),"restart");
});
