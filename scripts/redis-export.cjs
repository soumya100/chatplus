"use strict";
const {execFileSync} = require("node:child_process");
const {readFileSync} = require("node:fs");
const {openArchive} = require("./backup-archive.cjs");

const read = {string:["GET"],set:["SMEMBERS"],hash:["HGETALL"],list:["LRANGE","0","-1"],zset:["ZRANGE","0","-1","WITHSCORES"]};
const write = {string:"SET",set:"SADD",hash:"HSET",list:"RPUSH",zset:"ZADD"};
const excluded = /^(staging|preview|ci-smoke|ci-passkeys):/;
function requireValid(ok) { if (!ok) throw Error("Incomplete or unsupported Redis data"); }
function decode(value) {
  requireValid(typeof value==="string");
  const bytes=Buffer.from(value,"base64");
  requireValid(bytes.toString("base64")===value);
  return bytes;
}
function text(value) {
  const bytes=decode(value);
  const s=bytes.toString("utf8");
  requireValid(Buffer.from(s).equals(bytes));
  return s;
}

// A bounded logical export. Never issue write commands or log Redis responses.
class BackupError extends Error {}
function upstash(url,token) {
  if(!(/^https:\/\/[a-z0-9-]+\.upstash\.io\/?$/.test(url))) throw new BackupError("Enter only the Upstash HTTPS REST URL.");
  if(!token || /[\s'"]/.test(token)) throw new BackupError("Enter only the backup ACL REST token.");
  let remaining=4000;
  return async commands=>{
    remaining-=commands.length;
    if (remaining<0) throw Error("Redis export command budget reached");
    const response=await fetch(url.replace(/\/$/,"")+"/pipeline",{
      method:"POST",redirect:"error",signal:AbortSignal.timeout(20000),
      headers:{Authorization:"Bearer "+token,"Content-Type":"application/json","Upstash-Encoding":"base64"},
      body:JSON.stringify(commands)
    });
    if(!response.ok) throw new BackupError("Upstash HTTP "+response.status+". Check REST credentials, ACL and quota.");
    const rows=await response.json();
    requireValid(Array.isArray(rows) && rows.length===commands.length);
    return rows.map((row,index)=>{
      if(row?.error) {
        const op=commands[index][0];
        const label=["SCAN","TYPE","PTTL","GET","SMEMBERS","HGETALL","LRANGE","ZRANGE"].includes(op)?op:"command";
        if(/NOPERM|not allowed|not permitted|permission|forbidden|restricted|read.only/i.test(row.error))
          throw new BackupError("Upstash denied "+label+". Use the dedicated backup ACL REST token. The built-in Read Only token blocks SCAN.");
        throw new BackupError("Upstash rejected "+label+". Check permissions, limits and data types.");
      }
      requireValid(row && Object.hasOwn(row,"result"));
      return row.result;
    });
  };
}

async function snapshot(run) {
  const keys=new Set(), records=[];
  let cursor="0", pages=0, bytes=0;
  do {
    requireValid(++pages<=200);
    const [[next,names]]=await run([["SCAN",cursor,"COUNT","100"]]);
    cursor=typeof next==="number"?String(next):text(next);
    requireValid(/^\d+$/.test(cursor) && Array.isArray(names));
    for (const name of names) {
      const k=text(name);
      if (!excluded.test(k)) keys.add(k);
    }
    requireValid(keys.size<=1200);
  } while (cursor!=="0");
  const sorted=[...keys].sort();
  for(let i=0;i<sorted.length;i+=16) {
    const batch=sorted.slice(i,i+16);
    const types=await run(batch.map(k=>["TYPE",k]));
    const commands=[], metadata=[];
    for (const [j,k] of batch.entries()) {
      const type=text(types[j]);
      if(type==="none") continue;
      requireValid(Object.hasOwn(read,type));
      const [op,...args]=read[type];
      metadata.push({k,type});
      commands.push([op,k,...args],["PTTL",k]);
    }
    if(!commands.length) continue;
    const start=Date.now(), values=await run(commands);
    for(const [j,{k,type}] of metadata.entries()) {
      const ttl=values[j*2+1], value=values[j*2];
      if(ttl===-2) continue;
      requireValid(Number.isSafeInteger(ttl) && ttl>=-1);
      const data=type==="string"?[value]:value;
      const row={k,type,data,expires:ttl===-1?-1:start+ttl};
      bytes+=Buffer.byteLength(JSON.stringify(row))+1;
      requireValid(bytes<30*1024*1024);
      records.push(row);
    }
  }
  const result=Buffer.from(JSON.stringify({format:"chatplus-logical-v1",records}));
  restoreCommands(result);
  return result;
}

function restoreCommands(plain, now=Date.now()) {
  const {format,records}=JSON.parse(plain.toString("utf8"));
  requireValid(format==="chatplus-logical-v1" && Array.isArray(records) && records.length>0);
  const seen=new Set(), commands=[];
  for (const {k,type,data,expires} of records) {
    requireValid(typeof k==="string" && k && !excluded.test(k) && !seen.has(k));
    seen.add(k);
    requireValid(Object.hasOwn(write,type) && Array.isArray(data) && data.length);
    requireValid(Number.isSafeInteger(expires) && (expires===-1 || expires>0));
    if(type==="string") requireValid(data.length===1);
    if(type==="zset" || type==="hash") requireValid(data.length%2===0);
    const args=data.map(decode);
    if(type==="zset") for(let i=0;i<args.length;i+=2) [args[i],args[i+1]]=[args[i+1],args[i]];
    if(expires!==-1 && expires<=now) continue;
    commands.push([write[type],k,...args]);
    if(expires!==-1) commands.push(["PEXPIREAT",k,String(expires)]);
  }
  requireValid(commands.length);
  return commands;
}

function dockerEnv() {
  const keys=["PATH","HOME","USERPROFILE","SystemRoot","LOCALAPPDATA","APPDATA","TEMP","TMP"];
  return Object.fromEntries(keys.filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
}

// Only generate fixed, length-prefixed RESP commands for a fresh, offline container.
function restore(plain,target) {
  requireValid(/^backup-target-[a-f0-9-]{36}$/.test(target));
  const commands=restoreCommands(plain), chunks=[];
  for (const command of commands) {
    chunks.push(Buffer.from("*"+command.length+"\r\n"));
    for(const arg of command) {
      const b=Buffer.from(arg);
      chunks.push(Buffer.from("$"+b.length+"\r\n"),b,Buffer.from("\r\n"));
    }
  }
  const result=execFileSync("docker",["exec","-i",target,"redis-cli","--pipe"],{
    input:Buffer.concat(chunks),timeout:60000,encoding:"utf8",stdio:["pipe","pipe","pipe"],env:dockerEnv()
  });
  requireValid(result.includes("errors: 0, replies: "+commands.length+"\n") || result.trim().endsWith("errors: 0, replies: "+commands.length));
}
module.exports={snapshot,upstash,restoreCommands,restore,BackupError,dockerEnv};

if(require.main===module) {
  // Recovery always starts a new network-isolated database. Never restore in place.
  const id="backup-target-"+require("node:crypto").randomUUID();
  const docker=(...args)=>execFileSync("docker",args,{env:dockerEnv(),stdio:"pipe"});
  const plain=openArchive(readFileSync(process.argv[2]),Buffer.from(process.env.BACKUP_KEY_HEX || "","hex"));
  restoreCommands(plain);
  docker("run","-d","--network","none","--name",id,"redis:7.4-alpine");
  try {
    docker("exec",id,"sh","-c","for i in 1 2 3 4 5; do redis-cli ping | grep -q PONG && exit 0; sleep 1; done; exit 1");
    restore(plain,id);
    console.log("Isolated recovery complete:",id);
  } catch {
    docker("rm","-fv",id);
    throw Error("Isolated recovery failed");
  }
}
