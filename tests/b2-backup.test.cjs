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
