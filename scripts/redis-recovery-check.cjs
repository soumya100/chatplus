"use strict";
const {randomBytes, randomUUID}=require("node:crypto");
const {execFileSync}=require("node:child_process");
const {seal,openArchive}=require("./backup-archive.cjs");
const {snapshot,upstash,restore,restoreCommands}=require("./redis-export.cjs");

// Run only on a trusted host. No external Redis endpoint is accepted as a target.
function checkRecovery(plain) {
  const id="backup-target-"+randomUUID();
  const docker=(...args)=>execFileSync("docker",args,{
    env:{PATH:process.env.PATH,HOME:process.env.HOME},stdio:"pipe",timeout:90000,encoding:"utf8"
  }).trim();
  restoreCommands(plain);
  try {
    docker("run","-d","--network","none","--tmpfs","/data","--name",id,
      "redis:7.4-alpine","redis-server","--save","","--appendonly","no");
    docker("exec",id,"sh","-c","for i in 1 2 3 4 5; do redis-cli ping | grep -q PONG && exit 0; sleep 1; done; exit 1");
    const count=()=>restoreCommands(plain).filter(([op])=>op!=="PEXPIREAT").length;
    const before=count();
    restore(plain,id);
    const actual=Number(docker("exec",id,"redis-cli","--raw","DBSIZE"));
    if(!Number.isSafeInteger(actual)||actual<1||actual>before||actual<count())
      throw Error("Unexpected restored key count");
    console.log("Isolated restore accepted all commands and matched the snapshot key count within TTL bounds.");
  } finally {
    docker("rm","-fv",id);
  }
}

async function rehearse(read,verify=checkRecovery) {
  const plain=await snapshot(read);
  const key=randomBytes(32);
  const recovered=openArchive(seal(plain,key),key);
  if(!plain.equals(recovered)) throw Error("Round trip mismatch");
  verify(recovered);
}
module.exports={checkRecovery,rehearse};
if(require.main===module) {
  (async()=>{
    const {BACKUP_REDIS_URL:url,BACKUP_REDIS_READ_ONLY_TOKEN:token}=process.env;
    if(process.argv[2]!=="--local-read-only" || process.env.GITHUB_ACTIONS) throw Error("Local use only");
    await rehearse(upstash(url,token));
  })().catch(()=>{
    console.error("Local check failed. Check Docker, read-only REST credentials, supported data and quotas. Check for leftover backup-target containers.");
    process.exitCode=1;
  });
}
