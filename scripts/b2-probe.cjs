"use strict";
const {randomBytes, randomUUID} = require("node:crypto");
const {execFileSync} = require("node:child_process");
const {mkdtempSync, writeFileSync, readFileSync, rmSync} = require("node:fs");
const {join} = require("node:path");
const {tmpdir} = require("node:os");
const {seal, openArchive} = require("./backup-archive.cjs");

function config(env) {
  for (const name of ["B2_KEY_ID","B2_APPLICATION_KEY","B2_ENDPOINT","B2_BUCKET_NAME"]) {
    if (!env[name]?.trim()) throw Error("Missing environment secret " + name);
  }
  const match = /^(?:https:\/\/)?s3\.([a-z0-9-]+)\.backblazeb2\.com\/?$/.exec(env.B2_ENDPOINT.trim());
  if (!match || !/^[a-zA-Z0-9-]{6,50}$/.test(env.B2_BUCKET_NAME)) throw Error("Invalid B2 endpoint or bucket name");
  return {region:match[1], bucket:env.B2_BUCKET_NAME};
}

function probe(call) {
  const directory = mkdtempSync(join(tmpdir(),"chatplus-probe-"));
  try {
    const acl = call("get-bucket-acl");
    if (!acl.Grants?.length || acl.Grants.some(g => g.Grantee?.Type !== "CanonicalUser" ||
        !acl.Owner?.ID || g.Grantee.ID !== acl.Owner.ID)) throw Error("Private bucket ACL required");
    const key = randomBytes(32);
    const fixture = Buffer.from(JSON.stringify({id:randomUUID(),text:"synthetic test ".repeat(200)}));
    const archive = seal(fixture,key);
    if (archive.length > 4096) throw Error("Probe size exceeded");
    const input = join(directory,"input");
    const output = join(directory,"output");
    writeFileSync(input,archive,{mode:0o600});
    const object = ["--key","checks/"+randomUUID()+".bin"];
    call("put-object",...object,"--body",input,"--content-type","application/octet-stream","--server-side-encryption","AES256");
    call("get-object",...object,output);
    if (!openArchive(readFileSync(output),key).equals(fixture)) throw Error("Recovery mismatch");
    console.log("Synthetic round trip complete. Archive bytes:",archive.length);
  } finally {
    rmSync(directory,{recursive:true,force:true});
  }
}

if (require.main === module) {
  if (process.env.GITHUB_REPOSITORY !== "soumya100/chatplus" || process.env.GITHUB_REF !== "refs/heads/main" ||
      process.env.GITHUB_EVENT_NAME !== "workflow_dispatch") throw Error("Manual main workflow required");
  const {region,bucket} = config(process.env);
  let step = "initialization";
  try {
    probe((operation,...args) => {
      step = operation;
      const response = execFileSync("aws",["--no-cli-pager","--region",region,"--endpoint-url",
        "https://s3."+region+".backblazeb2.com","--output","json","s3api",operation,"--bucket",bucket,...args],{
        encoding:"utf8",timeout:45000,stdio:["ignore","pipe","pipe"],
        env:{PATH:process.env.PATH,AWS_ACCESS_KEY_ID:process.env.B2_KEY_ID,
          AWS_SECRET_ACCESS_KEY:process.env.B2_APPLICATION_KEY,AWS_EC2_METADATA_DISABLED:"true",
          AWS_REQUEST_CHECKSUM_CALCULATION:"when_required",AWS_RESPONSE_CHECKSUM_VALIDATION:"when_required",
          AWS_MAX_ATTEMPTS:"1"}
      });
      return JSON.parse(response || "{}");
    });
  } catch {
    console.error("B2 verification failed at "+step+". Check private bucket access, region and bucket-specific permissions.");
    process.exitCode = 1;
  }
}
module.exports = {config,probe};
