const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const ts=require("typescript");
const code=ts.transpileModule(fs.readFileSync("src/lib/e2ee/olm-claim-recovery.ts","utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const mod={exports:{}};
new Function("require","module","exports",code)(require,mod,mod.exports);
const {prepareNativeOlmClaim}=mod.exports;
function fixture(){
  let intent,missing={id:"request-1",body:"{}"},fault="",claims=0,applies=0;
  const ops={generation:"epoch",recover:false,read:async()=>intent,write:async v=>{intent=v},missing:async()=>missing,
    claim:async()=>{claims++;if(fault==="claim")throw Error("lost response");return "fresh-prekey-"+claims},
    beforeApply:async()=>{if(fault==="roster")throw Error("roster changed")},
    apply:async(_r,response)=>{applies++;assert.match(response,/^fresh-prekey-/);if(fault==="before")throw Error("native interrupted");missing=null;if(fault==="after")throw Error("native committed before interruption")}};
  return {ops,state:()=>({intent,claims,applies}),fault:v=>fault=v,missing:v=>missing=v};
}
test("successful native claim clears journal only after missing sessions recheck",async()=>{
  const f=fixture();
  assert.equal(await prepareNativeOlmClaim(f.ops),"prepared");
  assert.deepEqual(f.state(),{intent:undefined,claims:1,applies:1});
});
test("lost claim response blocks ordinary retry and explicit recovery claims fresh keys",async()=>{
  const f=fixture();f.fault("claim");
  await assert.rejects(()=>prepareNativeOlmClaim(f.ops),/lost response/);
  assert.equal(f.state().intent.stage,"claiming");
  await assert.rejects(()=>prepareNativeOlmClaim(f.ops),/explicit recovery/);
  f.fault("");f.missing({id:"request-2",body:"{}"});
  assert.equal(await prepareNativeOlmClaim({...f.ops,recover:true}),"prepared");
  assert.equal(f.state().claims,2);
  assert.equal(f.state().applies,1);
});
test("ambiguous native application is never repeated for the same request",async()=>{
  const f=fixture();f.fault("before");
  await assert.rejects(()=>prepareNativeOlmClaim(f.ops),/native interrupted/);
  assert.equal(f.state().intent.stage,"applying");
  f.fault("");
  await assert.rejects(()=>prepareNativeOlmClaim({...f.ops,recover:true}),/ambiguous/);
  assert.equal(f.state().applies,1);
  f.missing({id:"request-2",body:"{}"});
  assert.equal(await prepareNativeOlmClaim({...f.ops,recover:true}),"prepared");
  assert.equal(f.state().claims,2);
});
test("recovery observes completed native transition without reapplying response",async()=>{
  const f=fixture();f.fault("after");
  await assert.rejects(()=>prepareNativeOlmClaim(f.ops),/native committed/);
  assert.equal(await prepareNativeOlmClaim({...f.ops,recover:true}),"already-prepared");
  assert.deepEqual(f.state(),{intent:undefined,claims:1,applies:1});
});
test("changed roster prevents native apply",async()=>{
  const f=fixture();f.fault("roster");
  await assert.rejects(()=>prepareNativeOlmClaim(f.ops),/roster changed/);
  assert.equal(f.state().applies,0);
  assert.equal(f.state().intent.stage,"claiming");
});
