"use strict";
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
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
      [["SET","temporary","fixture","PXAT",deadline],["GET","temporary"],"fixture"],
    ];
    for (const [write] of records) redis(source,...write);
    function verify(name) {
      assert.equal(redis(name,"DBSIZE"),String(records.length));
      for (const [,read,value] of records) {
        assert.equal(redis(name,...read),value);
        assert.equal(redis(name,"PEXPIRETIME",read[1]),read[1]==="temporary"?deadline:"-1");
      }
    }
    verify(source);
    assert.equal(redis(source,"SAVE"),"OK");
    const original = docker("exec",source,"cat","/data/dump.rdb");
    docker("stop",source);
    const recovered = roundTrip(original);
    assert.ok(original.equals(recovered),"Snapshot bytes changed");
    const file = join(dir,"dump.rdb");
    writeFileSync(file,recovered,{mode:0o600});
    docker("cp",file,target+":/data/dump.rdb");
    await start(target);
    verify(target);
    console.log("Restored all six synthetic Redis keys with matching values, scores and absolute expirations.");
  } finally {
    rmSync(dir,{recursive:true,force:true});
    if (containers.length) docker("rm","-fv",...containers);
  }
};
