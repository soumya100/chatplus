const test=require("node:test");
const assert=require("node:assert/strict");
const {validChatKey,legacyUrl,walk}=require("../scripts/backfill-legacy-media-references.cjs");
test("backfill accepts only staging legacy message namespace and excludes encrypted URLs",()=>{
  for(const key of ["staging:chat:owner--member:messages","staging:chat:group--g1:messages"])assert.equal(validChatKey(key),true);
  for(const key of ["chat:owner--member:messages","staging:e2ee:messages","staging:chat:owner--owner:messages","staging:chat:group--:messages"])assert.equal(validChatKey(key),false);
  assert.equal(legacyUrl("https://bucket.public.blob.vercel-storage.com/file.png"),true);
  for(const url of ["https://evil.example/file.png","https://bucket.public.blob.vercel-storage.com/e2ee/file.bin","https://bucket.public.blob.vercel-storage.com/%65%32%65%65/file.bin"])assert.equal(legacyUrl(url),false);
});
test("backfill scans bounded pages, detects alias and terminal-state conflicts, and does not expose raw rows in aggregate result",async()=>{
  const key="staging:chat:owner--member:messages";
  const base="https://bucket.public.blob.vercel-storage.com/";
  const raw=(id,mediaUrl)=>JSON.stringify({id,mediaUrl});
  const redis={
    scan:async()=>["0",[key]],
    zscan:async(_key,cursor)=>cursor==="0"?["7",[raw("a",base+"file.png"),"1"]]:["0",[raw("b",base+"%66ile.png"),"2","broken","3"]],
    get:async()=>null,
  };
  const visited=[];
  assert.deepEqual(await walk(redis,async(...args)=>{visited.push(args);return true;}),{keys:1,rows:3,refs:1,issues:2});
  assert.equal(visited.length,1);
  assert.equal(visited[0][2],"a");
  redis.get=async()=>"deleting";
  assert.equal((await walk(redis)).issues,3);
});
