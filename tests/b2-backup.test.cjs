const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {randomBytes} = require("node:crypto");
const {seal,openArchive} = require("../scripts/backup-archive.cjs");
const {config,probe} = require("../scripts/b2-probe.cjs");

test("archive round trip, fresh nonce and authenticated corruption detection",()=>{
  const bytes = randomBytes(16384), key = randomBytes(32);
  const packed = seal(bytes,key);
  assert.deepEqual(openArchive(packed,key),bytes);
  assert.ok(!seal(bytes,key).equals(packed));
  assert.throws(()=>openArchive(packed,randomBytes(32)));
  assert.throws(()=>openArchive(packed.subarray(0,-1),key));
  for (const offset of [0,20,34,packed.length-1]) {
    const copy = Buffer.from(packed);
    copy[offset] ^= 1;
    assert.throws(()=>openArchive(copy,key));
  }
});
test("reject missing secrets, insecure endpoints and unrelated hosts",()=>{
  const env = {B2_KEY_ID:"example",B2_APPLICATION_KEY:"example",B2_BUCKET_NAME:"fixture-bucket",B2_ENDPOINT:"s3.us-west-004.backblazeb2.com"};
  assert.equal(config(env).region,"us-west-004");
  for(const value of ["","http://"+env.B2_ENDPOINT,env.B2_ENDPOINT+".example.org","https://example.org"]) {
    assert.throws(()=>config({...env,B2_ENDPOINT:value}));
  }
  for (const key of Object.keys(env)) assert.throws(()=>config({...env,[key]:""}));
});
test("probe fails before writing if public or unknown",()=>{
  let writes=0;
  for (const Grants of [[],[{Grantee:{Type:"Group"}}],[{Grantee:{Type:"CanonicalUser",ID:"other"}}]]) {
    assert.throws(()=>probe(op=>{
      if(op!=="get-bucket-acl") writes++;
      return {Owner:{ID:"test"},Grants};
    }),/Private bucket/);
  }
  assert.equal(writes,0);
});
test("synthetic probe uses one small encrypted object and rejects modified downloads",()=>{
  function run(tamper) {
    let bytes, name;
    probe((op,...args)=>{
      if(op==="get-bucket-acl") return {Owner:{ID:"one"},Grants:[{Grantee:{Type:"CanonicalUser",ID:"one"}}]};
      if(op==="list-object-versions") return {IsTruncated:false};
      if(op==="put-object") {
        name = args[1];
        bytes = fs.readFileSync(args[3]);
        assert.match(name,/^checks\//);
        assert.ok(bytes.length < 4096 && !bytes.includes("synthetic test"));
        return;
      }
      assert.equal(op,"get-object");
      assert.equal(args[1],name);
      if(tamper) bytes[bytes.length-1]^=1;
      fs.writeFileSync(args.at(-1),bytes);
    });
  }
  run(false);
  assert.throws(()=>run(true));
});

test("test bucket limit includes previous versions and rejects incomplete results",()=>{
  const {checkBudget} = require("../scripts/b2-probe.cjs");
  assert.throws(()=>checkBudget({IsTruncated:true}));
  assert.throws(()=>checkBudget({IsTruncated:false,Versions:[{Size:5000000},{Size:5000000}]}));
  assert.throws(()=>checkBudget({IsTruncated:false,Versions:[{}]}));
  checkBudget({IsTruncated:false,Versions:[{Size:100}]});
});
test("check the B2 account response before any upload",()=>{
  const {verifyScope}=require("../scripts/b2-probe.cjs");
  const allowed = {buckets:[{name:"fixture"}],capabilities:["listFiles","readFiles","writeFiles"]};
  const storage = {allowed,s3ApiUrl:"https://s3.us-west-004.backblazeb2.com"};
  verifyScope(storage,"us-west-004","fixture");
  assert.throws(()=>verifyScope(storage,"us-east-005","fixture"));
  for (const bad of [{buckets:null},{buckets:[{name:"other"}]},{capabilities:[]},{namePrefix:"elsewhere/"}]) {
    assert.throws(()=>verifyScope({...storage,allowed:{...allowed,...bad}},"us-west-004","fixture"));
  }
});

const {snapshot,restoreCommands,upstash}=require("../scripts/redis-export.cjs");
const {expired,inventory}=require("../scripts/backup-policy.cjs");
const {backup}=require("../scripts/b2-daily.cjs");
const enc=s=>Buffer.from(s).toString("base64");
const readFixture=async commands=>commands.map(([op])=>{
  if(op==="SCAN") return [enc("0"),["message","staging:message","message"].map(enc)];
  if(op==="TYPE") return enc("string");
  if(op==="GET") return enc("message\0\r\n");
  if(op==="PTTL") return -1;
  throw Error("unexpected operation");
});

test("logical export isolates staging, deduplicates SCAN and preserves binary values",async()=>{
  const data=await snapshot(readFixture);
  assert.deepEqual(restoreCommands(data),[["SET","message",Buffer.from("message\0\r\n")]]);
  const parsed=JSON.parse(data);
  parsed.records.push({...parsed.records[0],k:"expired",expires:1});
  assert.equal(restoreCommands(Buffer.from(JSON.stringify(parsed))).length,1);
  parsed.records[0].type="stream";
  assert.throws(()=>restoreCommands(Buffer.from(JSON.stringify(parsed))));
  assert.throws(()=>upstash("https://example.com","dummy"));
});

const day=86400000;
function copies() {
  return Array.from({length:50},(_,i)=>{
    const date=new Date(Date.UTC(2026,11,25)-day*i).toISOString();
    return {Key:"redis-v1/"+date.slice(0,19).replaceAll(":","-")+"Z-11111111-1111-1111-1111-111111111111.bin",
      LastModified:date,Size:1024,VersionId:"version-"+i,IsLatest:true};
  });
}
test("retention protects seven daily and four older weekly copies plus unrelated objects",()=>{
  const list=copies();
  const extras=[{...list[45],Key:"checks/fixture.bin"},{...list[46],IsLatest:false}];
  const remove=expired([...list,...extras],Date.parse(list[0].LastModified));
  const keep=list.filter(item=>!remove.some(v=>v.Key===item.Key));
  assert.equal(remove.length,39);
  assert.equal(keep.length,11);
  assert.deepEqual(keep.slice(0,7),list.slice(0,7));
  assert.equal(new Set(keep.slice(7).map(v=>Math.floor((Date.parse(v.LastModified)/day+3)/7))).size,4);
  assert.throws(()=>inventory({IsTruncated:false,Versions:list},1000));
  assert.throws(()=>inventory({IsTruncated:true},500000000));
});

test("daily backup never prunes before successful verification or while disabled",async()=>{
  const key=randomBytes(32);
  for(const mode of ["corrupt","disabled","enabled","failed-upload","failed-restore"]) {
    let stored,deleted=0,verified=false;
    function call(op,...args) {
      if(op==="get-bucket-acl") return {Owner:{ID:"one"},Grants:[{Grantee:{Type:"CanonicalUser",ID:"one"}}]};
      if(op==="list-object-versions") return {IsTruncated:false,Versions:copies().map((v,i)=>({...v,LastModified:new Date(Date.now()-(i+1)*day).toISOString()}))};
      if(op==="put-object") {
        if(mode==="failed-upload") throw Error("unavailable");
        stored=fs.readFileSync(args[3]);
        assert.ok(!stored.includes("chatplus-logical-v1"));
        return {VersionId:"fresh"};
      }
      if(op==="get-object") {
        assert.equal(args[3],"fresh");
        if(mode==="corrupt") stored[stored.length-1]^=1;
        fs.writeFileSync(args.at(-1),stored);
        verified=true;
        return;
      }
      assert.equal(op,"delete-object");
      assert.equal(args[2],"--version-id");
      assert.notEqual(args[3],"fresh");
      assert.ok(verified);
      deleted++;
    }
    const run=backup(call,readFixture,key,mode!=="disabled",null,()=>{
      if(mode==="failed-restore") throw Error("restore failed");
    });
    if(["corrupt","failed-upload","failed-restore"].includes(mode)) await assert.rejects(run);
    else await run;
    assert.equal(deleted,mode==="enabled"?12:0);
  }
});

test("scheduled backups require explicit main opt-in and report failures",()=>{
  const workflow=fs.readFileSync(require("node:path").join(__dirname,"../.github/workflows/redis-backup.yml"),"utf8");
  assert.match(workflow,/github.ref == 'refs\/heads\/main' .*vars.BACKUP_ENABLED == 'true'/);
  assert.match(workflow,/environment: backup\s/);
  assert.match(workflow,/if: failure\(\)/);
  assert.match(workflow,/GITHUB_STEP_SUMMARY/);
  assert.doesNotMatch(workflow,/pull_request|backup-testing/);
});

test("manual and scheduled authorizations are independent",()=>{
  const {enabled}=require("../scripts/b2-daily.cjs");
  for(const GITHUB_EVENT_NAME of ["schedule","workflow_dispatch","push","pull_request"]) {
    assert.equal(enabled({GITHUB_EVENT_NAME}),false);
    assert.equal(enabled({GITHUB_EVENT_NAME,BACKUP_MANUAL_ENABLED:"true"}),GITHUB_EVENT_NAME==="workflow_dispatch");
    assert.equal(enabled({GITHUB_EVENT_NAME,BACKUP_ENABLED:"true"}),GITHUB_EVENT_NAME==="schedule");
  }
});

test("local rehearsal passes only a recovered snapshot to the verifier",async()=>{
  const {rehearse}=require("../scripts/redis-recovery-check.cjs");
  let checked=false;
  await rehearse(readFixture,bytes=>{
    assert.equal(JSON.parse(bytes).format,"chatplus-logical-v1");
    checked=true;
  });
  assert.ok(checked);
  await assert.rejects(rehearse(readFixture,()=>{throw Error("failed restore")}));
});

test("backup ACL failures identify the command without printing provider content",async t=>{
  const {upstash,BackupError,dockerEnv}=require("../scripts/redis-export.cjs");
  const request=upstash("https://fixture.upstash.io","dummy");
  t.mock.method(globalThis,"fetch",async()=>Response.json([{error:"NOPERM private-value"}]));
  await assert.rejects(request([["SCAN","0"]]),err=>err instanceof BackupError && /denied SCAN/.test(err.message) && !err.message.includes("private-value"));
  assert.ok(!Object.hasOwn(dockerEnv(),"BACKUP_REDIS_READ_ONLY_TOKEN"));
});
