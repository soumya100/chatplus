const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const ts=require("typescript");
const {createHash}=require("node:crypto");
const code=ts.transpileModule(fs.readFileSync("src/lib/e2ee/legacy-migration-contract.ts","utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const mod={exports:{}};
new Function("require","module","exports",code)(require,mod,mod.exports);
const m=mod.exports,now=1700000000000;
const origin="https://chatplus-git-staging-soumya100s-projects.vercel.app",generation="a".repeat(64),activationId="b".repeat(32);
const roomId="!chatplus-direct-"+createHash("sha256").update(JSON.stringify(["chatplus-e2ee-direct-room-v1",origin,"alice","bob",generation,activationId])).digest("hex")+":chatplus.invalid";
const scope={origin,actor:"alice",peer:"bob",generation,activationId,roomId,migrationId:"c".repeat(32),checkpoint:"d".repeat(64)};
const source={id:"legacy_one",senderId:"alice",receiverId:"bob",text:"  exact historical text  ",timestamp:now-1000,senderName:"Alice"};
test("legacy migration payload preserves exact text and original timestamp with stable source identity",async()=>{
  const p=await m.prepareLegacyMigrationPayload(scope,source,now);
  assert.equal(p.body,source.text);
  assert.deepEqual(p.original,{id:source.id,senderId:"alice",receiverId:"bob",timestamp:source.timestamp});
  assert.deepEqual(await m.prepareLegacyMigrationPayload(scope,source,now),p);
  assert.equal((await m.prepareLegacyMigrationPayload(scope,{...source,text:"changed"},now)).eventId,p.eventId);
  assert.notEqual((await m.prepareLegacyMigrationPayload(scope,{...source,id:"legacy_two"},now)).eventId,p.eventId);
  assert.notEqual((await m.prepareLegacyMigrationPayload({...scope,migrationId:"e".repeat(32)},source,now)).eventId,p.eventId);
  assert.deepEqual(await m.validateLegacyMigrationPayload(scope,p,"alice",p.eventId,now),p);
});
test("migration refuses other authors, unsupported metadata, wrong scope and invalid provenance",async()=>{
  const p=await m.prepareLegacyMigrationPayload(scope,source,now);
  for(const change of [{senderId:"bob",receiverId:"alice"},{receiverId:"mallory"},{timestamp:now+1},{text:"x".repeat(501)},{mediaUrl:"https://fixture.invalid"},{replyTo:{id:"a"}},{isEdited:true},{isDeleted:true},{expiresAt:now+1},{unknown:true}])await assert.rejects(m.prepareLegacyMigrationPayload(scope,{...source,...change},now));
  for(const change of [{origin:"https://production.invalid"},{roomId:"!chatplus-direct-"+"e".repeat(64)+":chatplus.invalid"},{generation:"f".repeat(64)},{actor:"bob"}])await assert.rejects(m.prepareLegacyMigrationPayload({...scope,...change},source,now));
  for(const change of [{checkpoint:"e".repeat(64)},{migrationId:"f".repeat(32)},{original:{...p.original,senderId:"bob"}},{original:{...p.original,id:"different"}},{activationId:"e".repeat(32)}])await assert.rejects(m.validateLegacyMigrationPayload(scope,{...p,...change},"alice",p.eventId,now));
  await assert.rejects(m.validateLegacyMigrationPayload(scope,p,"bob",p.eventId,now));
  await assert.rejects(m.validateLegacyMigrationPayload(scope,p,"alice","f".repeat(32),now));
});
test("exact destination receipt cannot substitute another event or fingerprint",()=>{
  const expected={eventId:"a".repeat(32),fingerprint:"b".repeat(64)};
  const accepted={state:"accepted",...expected,sequence:1};
  assert.deepEqual(m.reconcileLegacyMigrationReceipt(expected,accepted),accepted);
  assert.equal(m.reconcileLegacyMigrationReceipt(expected,{state:"unknown",eventId:expected.eventId}).state,"unknown");
  for(const change of [{eventId:"c".repeat(32)},{fingerprint:"d".repeat(64)},{sequence:0},{extra:true}])assert.throws(()=>m.reconcileLegacyMigrationReceipt(expected,{...accepted,...change}));
  assert.throws(()=>m.reconcileLegacyMigrationReceipt(expected,{state:"unknown",eventId:"f".repeat(32)}));
});
