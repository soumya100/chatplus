"use strict";
const {randomBytes, randomUUID}=require("node:crypto");
const {execFileSync}=require("node:child_process");
const {seal,openArchive}=require("./backup-archive.cjs");
const {snapshot,upstash,restore,restoreCommands,BackupError,dockerEnv}=require("./redis-export.cjs");

// Run only on a trusted host. No external Redis endpoint is accepted as a target.
function checkRecovery(plain) {
  const id="backup-target-"+randomUUID();
  const docker=(...args)=>execFileSync("docker",args,{
    env:dockerEnv(),stdio:"pipe",timeout:90000,encoding:"utf8"
  }).trim();
  restoreCommands(plain);
  let phase="starting redis:7.4-alpine",failed=false;
  try {
    docker("run","-d","--network","none","--tmpfs","/data","--name",id,
      "redis:7.4-alpine","redis-server","--save","","--appendonly","no");
    phase="waiting for isolated Redis";
    docker("exec",id,"sh","-c","for i in 1 2 3 4 5; do redis-cli ping | grep -q PONG && exit 0; sleep 1; done; exit 1");
    const count=()=>restoreCommands(plain).filter(([op])=>op!=="PEXPIREAT").length;
    const before=count();
    phase="restoring Redis commands";
    restore(plain,id);
    phase="checking restored key counts";
    const actual=Number(docker("exec",id,"redis-cli","--raw","DBSIZE"));
    if(!Number.isSafeInteger(actual)||actual<1||actual>before||actual<count())
      throw Error("Unexpected restored key count");
    console.log("Isolated restore accepted all commands and matched the snapshot key count within TTL bounds.");
  } catch {
    failed=true;
    throw new BackupError("Docker failed while "+phase+". Check Docker Desktop and the Redis image.");
  } finally {
    try { docker("rm","-fv",id); }
    catch {
      console.error("Check for leftover container "+id);
      if(!failed) throw new BackupError("Docker cleanup failed.");
    }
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
  let phase="checking local arguments";
  (async()=>{
    const {BACKUP_REDIS_URL:url,BACKUP_REDIS_READ_ONLY_TOKEN:token}=process.env;
    if(process.argv[2]!=="--local-read-only" || process.env.GITHUB_ACTIONS) throw Error("Local use only");
    const read=upstash(url?.trim(),token?.trim());
    phase="checking Docker Desktop. Start Docker in Linux container mode and run docker info";
    const os=execFileSync("docker",["info","--format","{{.OSType}}"],{env:dockerEnv(),stdio:"pipe",timeout:20000,encoding:"utf8"}).trim();
    if(os!=="linux") throw new BackupError("Docker must use Linux containers.");
    await rehearse(async commands=>{
      phase="reading Upstash "+commands[0][0]+" pipeline. Check network and REST settings";
      const rows=await read(commands);
      phase="validating "+commands[0][0]+" response and snapshot";
      return rows;
    });
  })().catch(error=>{
    console.error("Local check failed. "+(error instanceof BackupError?error.message:phase+"."));
    process.exitCode=1;
  });
}
