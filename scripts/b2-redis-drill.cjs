"use strict";
const assert = require("node:assert/strict");
const {createHash, randomUUID} = require("node:crypto");
const {execFileSync} = require("node:child_process");
const {mkdtempSync, writeFileSync, rmSync} = require("node:fs");
const {join} = require("node:path");
const {tmpdir} = require("node:os");
const {setTimeout: sleep} = require("node:timers/promises");
const image = "redis:7.4-alpine";

// No host ports, cloud credentials or connections to a pre-existing database.
function docker(...args) {
  return execFileSync("docker",args,{timeout:60000,env:{PATH:process.env.PATH,HOME:process.env.HOME}});
}
function redis(name,...command) {
  return docker("exec",name,"redis-cli","-e","--raw",...command).toString().trimEnd();
}
async function start(name) {
  docker("start",name);
  for (let i=0;i<40;i++) {
    try { if (redis(name,"PING")==="PONG") return; } catch { /* starting */ }
    await sleep(250);
  }
  throw Error("Disposable Redis did not become ready");
}

// Synthetic storage values only. No account, browser key or real message is
// needed to check that restoring a chat preserves its permanent policy,
// opaque event bytes, index membership and independent expiration deadlines.
function directRecords(id, deadline) {
  const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const scope = digest(["direct", "alice", "bob"]);
  const activationId = id.replaceAll("-", "");
  const roomId = "!chatplus-direct-"+digest(id)+":chatplus.invalid";
  const room = digest(["direct", "https://fixture.invalid", roomId, activationId]);
  const field = digest(["alice", "fixture-device", activationId]);
  const policy = "chatplus-e2ee-direct-v2:"+JSON.stringify({
    version:1, mode:"encrypted-direct", participants:["alice","bob"],
    generation:digest(scope), activationId, roomId, activatedAt:Date.now()
  });
  const row = JSON.stringify({
    activationId, roomId, sequence:1, expiresAt:Number(deadline),
    content:{ciphertext:Buffer.from(id).toString("base64")}
  });
  const string = (key,value) => [["SET",key,value],["GET",key],value];
  const index = (key,score) => [["ZADD",key,score,field],["ZSCORE",key,field],score,deadline];
  const messages = "e2ee:direct-messages:"+room;
  return [
    string("e2ee:conversation-policy:"+scope,policy),
    string("e2ee:direct-message-sequence:"+room,"1"),
    string("e2ee:direct-index-version:"+room,"v1"),
    [["HSET",messages,field,row],["HGET",messages,field],row,deadline],
    index("e2ee:direct-sequence-index:"+room,"1"),
    index("e2ee:direct-expiry-index:"+room,deadline),
  ];
}

module.exports = async function drill(roundTrip) {
  const id = randomUUID();
  const source = "backup-source-"+id, target = "backup-target-"+id;
  const dir = mkdtempSync(join(tmpdir(),"redis-fixture-"));
  const containers = [];
  try {
    for (const name of [source,target]) {
      docker("create","--network","none","--name",name,image);
      containers.push(name);
    }
    await start(source);
    const deadline = String(Date.now()+600000);
    const records = [
      [["SET","message",id],["GET","message"],id],
      [["HSET","unread","chat","2"],["HGETALL","unread"],"chat\n2"],
      [["SADD","members","fixture"],["SMEMBERS","members"],"fixture"],
      [["ZADD","history","2","second","1","first"],["ZRANGE","history","0","-1","WITHSCORES"],"first\n1\nsecond\n2"],
      [["RPUSH","queue","a","b"],["LRANGE","queue","0","-1"],"a\nb"],
      [["SET","temporary","fixture"],["GET","temporary"],"fixture",deadline],
      ...directRecords(id, deadline),
    ];
    for (const [write,,,expires] of records) {
      redis(source,...write);
      if (expires) assert.equal(redis(source,"PEXPIREAT",write[1],expires),"1");
    }
    function verify(name,tolerance=0) {
      assert.equal(redis(name,"DBSIZE"),String(records.length));
      for (const [,read,value,expires] of records) {
        assert.equal(redis(name,...read),value);
        const expiry=redis(name,"PEXPIRETIME",read[1]);
        if(expires) assert.ok(Number(expiry)<=Number(expires)+10 && Number(expires)-Number(expiry)<=tolerance);
        else assert.equal(expiry,"-1");
      }
    }
    verify(source);
    assert.equal(redis(source,"SAVE"),"OK");
    const original = docker("exec",source,"cat","/data/dump.rdb");
    const logical = require("./redis-export.cjs");
    // Simulate the Upstash REST base64 wire format over the disposable Redis.
    const encode = v => Array.isArray(v) ? v.map(encode) :
      typeof v==="string" ? Buffer.from(v).toString("base64") : v;
    const exported = await logical.snapshot(async commands => commands.map(command=>{
      const response = docker("exec",source,"redis-cli","-2","--json",...command);
      return encode(JSON.parse(response.toString()));
    }));
    const logicalBytes = await roundTrip(exported,true);
    const other="backup-target-"+randomUUID();
    docker("create","--network","none","--name",other,image);
    containers.push(other);
    await start(other);
    logical.restore(logicalBytes,other);
    verify(other,5000);
    console.log("Logical restore verified",records.length,"keys including direct policy, message and indexes; TTL within 5 seconds.");
    docker("stop",source);
    const recovered = roundTrip(original);
    assert.ok(original.equals(recovered),"Snapshot bytes changed");
    const file = join(dir,"dump.rdb");
    writeFileSync(file,recovered,{mode:0o600});
    docker("cp",file,target+":/data/dump.rdb");
    await start(target);
    verify(target);
    console.log("RDB restore verified",records.length,"synthetic keys with matching values, scores and absolute expirations.");
  } finally {
    rmSync(dir,{recursive:true,force:true});
    if (containers.length) docker("rm","-fv",...containers);
  }
};
