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
  if (!match || !/^[a-zA-Z0-9-]{6,50}$/.test(env.B2_BUCKET_NAME.trim())) throw Error("Invalid B2 endpoint or bucket name");
  return {region:match[1], bucket:env.B2_BUCKET_NAME.trim()};
}

function checkBudget(list) {
  // A dedicated test bucket only. Count historical versions as well.
  if (list.IsTruncated !== false || !Array.isArray(list.Versions ?? [])) throw Error("Incomplete bucket inventory");
  let bytes = 0;
  for (const item of list.Versions ?? []) {
    if (!Number.isSafeInteger(item.Size) || item.Size < 0) throw Error("Invalid size");
    bytes += item.Size;
  }
  if (bytes + 4096 > 10000000) throw Error("Test bucket budget exceeded");
}

function probe(call, fixture = Buffer.from(JSON.stringify({id:randomUUID(),text:"synthetic test ".repeat(200)}))) {
  const directory = mkdtempSync(join(tmpdir(),"chatplus-probe-"));
  try {
    privateBucket(call);
    const key = randomBytes(32);
    checkBudget(call("list-object-versions","--no-paginate"));
    const archive = seal(fixture,key);
    if (archive.length > 4096) throw Error("Probe size exceeded");
    const input = join(directory,"input");
    const output = join(directory,"output");
    writeFileSync(input,archive,{mode:0o600});
    const object = ["--key","checks/"+randomUUID()+".bin"];
    call("put-object",...object,"--body",input,"--content-type","application/octet-stream","--server-side-encryption","AES256");
    call("get-object",...object,output);
    const restored = openArchive(readFileSync(output),key);
    if (!restored.equals(fixture)) throw Error("Recovery mismatch");
    console.log("Synthetic round trip complete. Archive bytes:",archive.length);
    return restored;
  } finally {
    rmSync(directory,{recursive:true,force:true});
  }
}

function verifyScope(storage, region, bucket) {
  const allowed = storage?.allowed;
  if (allowed?.buckets?.length !== 1 || allowed.buckets[0].name !== bucket)
    throw Error("B2 key must be restricted to the configured bucket");
  if (storage.s3ApiUrl !== "https://s3."+region+".backblazeb2.com")
    throw Error("Configured endpoint does not match the B2 account region");
  if (!["readFiles","writeFiles","listFiles"].every(c=>allowed.capabilities?.includes(c)))
    throw Error("Missing read, write or list permission");
  if (allowed.namePrefix && !"checks/".startsWith(allowed.namePrefix))
    throw Error("Key prefix does not permit test objects");
}

async function main() {
  const manual = process.env.GITHUB_REF === "refs/heads/main" && process.env.GITHUB_EVENT_NAME === "workflow_dispatch";
  const test = process.env.GITHUB_REF === "refs/heads/test/b2-private-backup-probe" && process.env.GITHUB_EVENT_NAME === "push";
  if (process.env.GITHUB_REPOSITORY !== "soumya100/chatplus" || !(manual || test)) throw Error("Unexpected probe context");
  const clientCall=await client(test);
  let step="initialization";
  try {
    const call=(operation,...args)=>{step=operation;return clientCall(operation,...args);};
    await require("./b2-redis-drill.cjs")((bytes,logical) => logical ? require("./b2-daily.cjs").backup(call,null,randomBytes(32),false,bytes) : probe(call,bytes));
  } catch (error) {
    const code = /\(([A-Za-z0-9]+)\) when calling/.exec(String(error.stderr || ""))?.[1];
    const safe = ["AccessDenied","InvalidAccessKeyId","SignatureDoesNotMatch","NoSuchBucket","InvalidRequest","InvalidArgument","Unauthorized","BadRequest","Forbidden","RequestTimeout"];
    console.error("B2 verification failed at "+step+" "+(safe.includes(code) ? code : "Check access, region, ACL or recovery constraints"));

    process.exitCode = 1;
  }
}
if (require.main === module) main().catch(error=>{ console.error(error.message); process.exitCode=1; });
module.exports = {config,probe,checkBudget,verifyScope,client,privateBucket};

function privateBucket(call) {
    const acl = call("get-bucket-acl");
    if (!acl.Grants?.length || acl.Grants.some(g => g.Grantee?.Type !== "CanonicalUser" ||
        !acl.Owner?.ID || g.Grantee.ID !== acl.Owner.ID)) throw Error("Private bucket ACL required");
}

async function client(test) {
  const {region,bucket} = config(process.env);
  if (test && /(^|-)(prod|production)(-|$)/i.test(bucket))
    throw Error("Testing refused a production-labelled bucket. Check B2_BUCKET_NAME in backup-testing.");
  const keyId = process.env.B2_KEY_ID.trim();
  const secret = process.env.B2_APPLICATION_KEY.trim();
  for (const [name,value] of [["B2_KEY_ID",keyId],["B2_APPLICATION_KEY",secret]]) {
    if (/["'\s:]/.test(value) || /^B2_\w+=/.test(value)) throw Error("Remove quotes, labels or embedded whitespace from "+name);
  }
  if (keyId === secret) throw Error("The two B2 credentials must be different");
  // Node HTTPS sends HTTP Basic auth directly to the fixed B2 host, without redirects.
  const response = await new Promise((resolve,reject)=>{
    require("node:https").get("https://api.backblazeb2.com/b2api/v4/b2_authorize_account",{
      auth:keyId+":"+secret, signal:AbortSignal.timeout(15000),
      headers:{Accept:"application/json","User-Agent":"ChatPlus-Backup-Check/1.0"}
    },resolve).on("error",()=>reject(Error("B2 connection failed")));
  });
  let body = "";
  for await (const chunk of response) {
    body += chunk;
    if (body.length > 65536) throw Error("Unexpected B2 response size");
  }
  let result;
  try {result = JSON.parse(body);} catch {throw Error("B2 returned non-JSON HTTP "+response.statusCode);}
  if (response.statusCode !== 200) {
    // Classify known provider errors, never output raw response fields.
    const known = ["unauthorized","unsupported","transaction_cap_exceeded","bad_auth_token",
      "invalid_auth_token","expired_auth_token","invalid_application_key","bad_request","access_denied","account_disabled"];
    const category = known.includes(result.code) ? result.code :
      /invalid authorization|bad credentials|invalid credentials|invalid application key|wrong key/i.test(result.message) ?
      "invalid credentials" : "unrecognized authorization response";
    throw Error("B2 native authorization failed: HTTP "+response.statusCode+" "+category);
  }
  verifyScope(result.apiInfo?.storageApi,region,bucket);
  if(!test && result.apiInfo.storageApi.allowed.namePrefix) throw Error("Full bucket inventory required");
  console.log("Bucket scope and region verified by B2.");
  if (test && !/(^|-)(test|testing|qa|sandbox|staging)(-|$)/i.test(bucket))
    throw Error("Testing requires confirmation of a custom bucket name before writing");
    const call = (operation,...args) => {

      const response = execFileSync("aws",["--no-cli-pager","--region",region,"--endpoint-url",
        "https://s3."+region+".backblazeb2.com","--output","json","s3api",operation,"--bucket",bucket,...args],{
        encoding:"utf8",timeout:45000,stdio:["ignore","pipe","pipe"],
        env:{PATH:process.env.PATH,AWS_ACCESS_KEY_ID:keyId,
          AWS_SECRET_ACCESS_KEY:secret,AWS_EC2_METADATA_DISABLED:"true",
          AWS_REQUEST_CHECKSUM_CALCULATION:"when_required",AWS_RESPONSE_CHECKSUM_VALIDATION:"when_required",
          AWS_MAX_ATTEMPTS:"1"}
      });
      return JSON.parse(response || "{}");
    };
    return call;
}
