"use strict";
const {randomUUID}=require("node:crypto");
const {mkdtempSync,rmSync,writeFileSync,readFileSync}=require("node:fs");
const {join}=require("node:path");
const {tmpdir}=require("node:os");
const {seal,openArchive}=require("./backup-archive.cjs");
const {inventory,expired}=require("./backup-policy.cjs");
const {snapshot,upstash,restoreCommands}=require("./redis-export.cjs");

async function backup(call,read,key,prune=false,fixture=null,verify=require("./redis-recovery-check.cjs").checkRecovery) {
  const {privateBucket}=require("./b2-probe.cjs");
  privateBucket(call);
  const list=call("list-object-versions","--no-paginate");
  const items=inventory(list,500000000-33554432-65536);
  if(fixture) require("./b2-probe.cjs").checkBudget(list);
  const plain=fixture || await snapshot(read);
  const archive=seal(plain,key);
  if(fixture && archive.length>4096) throw Error("Probe size exceeded");
  const dir=mkdtempSync(join(tmpdir(),"cp-daily-"));
  try {
    const name=(fixture?"checks/":"redis-v1/")+new Date().toISOString().slice(0,19).replaceAll(":","-")+"Z-"+randomUUID()+".bin";
    const file=join(dir,"archive");
    writeFileSync(file,archive,{mode:0o600});
    const saved=call("put-object","--key",name,"--body",file,"--content-type","application/octet-stream","--server-side-encryption","AES256");
    if(!saved.VersionId || saved.VersionId==="null") throw Error("No version returned");
    call("get-object","--key",name,"--version-id",saved.VersionId,file+".download");
    const recovered=openArchive(readFileSync(file+".download"),key);
    if(!plain.equals(recovered)) throw Error("Verification failed");
    restoreCommands(recovered);
    console.log("Verified encrypted logical backup. Bytes:",archive.length);
    verify(recovered);
    if(fixture) return recovered;
    const candidates=expired([...items,{Key:name,VersionId:saved.VersionId,IsLatest:true,LastModified:new Date().toISOString()}],Date.now());
    console.log("Retention candidates:",candidates.length,"pruning enabled:",prune);
    if(prune) for(const item of candidates.slice(0,12)) {
      call("delete-object","--key",item.Key,"--version-id",item.VersionId);
    }
  } finally {rmSync(dir,{recursive:true,force:true});}
}
function enabled(e) {
  return (e.GITHUB_EVENT_NAME==="schedule" && e.BACKUP_ENABLED==="true") ||
    (e.GITHUB_EVENT_NAME==="workflow_dispatch" && e.BACKUP_MANUAL_ENABLED==="true");
}
module.exports={backup,enabled};

if(require.main===module) {
  (async()=>{
    const e=process.env;
    if(e.GITHUB_REPOSITORY!=="soumya100/chatplus" || e.GITHUB_REF!=="refs/heads/main" ||
      !enabled(e) ||
      e.B2_BUCKET_NAME?.trim()!=="chatplus-production-backups-100" || !/^[0-9a-f]{64}$/i.test(e.BACKUP_KEY_HEX||""))
      throw Error("Production guards");
    const read=upstash(e.BACKUP_REDIS_URL,e.BACKUP_REDIS_READ_ONLY_TOKEN);
    const call=await require("./b2-probe.cjs").client(false);
    await backup(call,read,Buffer.from(e.BACKUP_KEY_HEX,"hex"),e.BACKUP_PRUNE==="true" && e.GITHUB_EVENT_NAME==="schedule");
  })().catch(()=>{
    console.error("::error::Backup did not complete. Verify environment, Redis limits, B2 caps, archive integrity and retention before retrying.");
    process.exitCode=1;
  });
}
