const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/group-api-harness.cjs");
const { validateCommunityAttachment, encryptCommunityAttachment, decryptCommunityAttachment, isCommunityEncryptedBlobUrl, MAX_COMMUNITY_ATTACHMENT_BYTES } = h.loadRoute("src/lib/community-attachment.ts");
const announcements = h.loadRoute("src/app/api/community/[communityId]/announcements/route.ts");
const context = { params: Promise.resolve({ communityId: "c1" }) };
const request = (id) => new Request("http://localhost/api/community/c1/announcements?attachment="+id);
const blobUrl = "https://store.public.blob.vercel-storage.com/community-encrypted/example.bin";
const id = "attachment-test-0001";
const bytes = Buffer.from("Community fixture\n");

test("community attachment validation: reject active formats, invalid signatures, empty and oversized files", () => {
  assert.equal(validateCommunityAttachment("notes.txt",bytes).fileSize,bytes.length);
  assert.equal(validateCommunityAttachment("report.pdf",Buffer.from("%PDF-1.4\n")).fileName,"report.pdf");
  assert.equal(validateCommunityAttachment("C:\\fakepath\\report.pdf",Buffer.from("%PDF-1.4\n")).fileName,"report.pdf");
  for (const [name,data] of [["bad.svg",Buffer.from("<svg/>")],["bad.png",bytes],["bad.pdf",bytes],["bad.txt",Buffer.from([0,255])],["empty.txt",Buffer.alloc(0)],["large.txt",Buffer.alloc(MAX_COMMUNITY_ATTACHMENT_BYTES+1)]]) {
    assert.throws(()=>validateCommunityAttachment(name,data));
  }
  assert.equal(isCommunityEncryptedBlobUrl(blobUrl),true);
  for (const url of ["https://evil.example/community-encrypted/example.bin","https://store.public.blob.vercel-storage.com/other.bin",blobUrl+"?secret=1",blobUrl+"#fragment"]) assert.equal(isCommunityEncryptedBlobUrl(url),false);
});

test("community attachment encryption: round trip, random nonce, ciphertext tamper and context binding", () => {
  const old = process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY;
  process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY = "ab".repeat(32);
  try {
    const first = encryptCommunityAttachment(bytes,"c1",id);
    const second = encryptCommunityAttachment(bytes,"c1",id);
    assert.notDeepEqual(first,second);
    assert.deepEqual(decryptCommunityAttachment(first,"c1",id),bytes);
    assert.throws(()=>decryptCommunityAttachment(first,"c2",id));
    assert.throws(()=>decryptCommunityAttachment(first,"c1","another-id"));
    const damaged = Buffer.from(first); damaged[damaged.length-1] ^= 1;
    assert.throws(()=>decryptCommunityAttachment(damaged,"c1",id));
    delete process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY;
    assert.throws(()=>encryptCommunityAttachment(bytes,"c1",id));
  } finally { if(old===undefined) delete process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY; else process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY=old; }
});

test("community attachment downloads: current membership, expiry, no public URL exposure and forced download", async () => {
  const oldKey = process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY;
  const oldFetch = global.fetch;
  process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY="ab".repeat(32);
  try {
    h.reset({session:null});
    assert.equal((await announcements.GET(request(id),context)).status,401);
    h.reset();
    h.seedKv("community:c1",{id:"c1",memberIds:["owner"],adminIds:["owner"],announcements:[]});
    const record={id,communityId:"c1",blobUrl,fileName:"notes.txt",fileSize:bytes.length,expiresAt:Date.now()+60000};
    h.seedKv("community:c1:attachment:"+id,record);
    let calls=0;
    const encrypted=encryptCommunityAttachment(bytes,"c1",id);
    global.fetch=async(url,options)=>{
      calls++; assert.equal(url,blobUrl); assert.equal(options.redirect,"error");
      return new Response(new Uint8Array(encrypted),{headers:{"content-length":String(encrypted.length)}});
    };
    h.setSession("other");
    assert.equal((await announcements.GET(request(id),context)).status,403);
    assert.equal(calls,0);
    h.setSession("owner");
    const response=await announcements.GET(request(id),context);
    assert.equal(response.status,200);
    assert.equal(response.headers.get("cache-control"),"private, no-store");
    assert.match(response.headers.get("content-disposition"),/^attachment;/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes);
    h.seedKv("community:c1:attachment:"+id,{...record,expiresAt:Date.now()-1});
    assert.equal((await announcements.GET(request(id),context)).status,404);
    assert.equal(calls,1);
  } finally {
    global.fetch=oldFetch;
    if(oldKey===undefined) delete process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY; else process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY=oldKey;
  }
});

test("community attachment uploads: reject non-admin before multipart parsing", async () => {
  h.reset();
  h.seedKv("community:c1",{id:"c1",memberIds:["owner","member"],adminIds:["owner"],ownerId:"owner"});
  h.setSession("member");
  const request = new Request("http://localhost/api/community/c1/announcements",{
    method:"POST",headers:{"content-type":"multipart/form-data; boundary=missing"},body:"malformed"
  });
  assert.equal((await announcements.POST(request,context)).status,403);
  assert.equal(request.bodyUsed,false);
});

test("community attachment download: revocation during storage fetch prevents plaintext response", async () => {
  const oldKey=process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY, oldFetch=global.fetch;
  process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY="ab".repeat(32);
  try {
    h.reset();
    h.seedKv("community:c1",{id:"c1",memberIds:["owner"],adminIds:["owner"],announcements:[]});
    h.seedKv("community:c1:attachment:"+id,{id,communityId:"c1",blobUrl,fileName:"notes.txt",fileSize:bytes.length,expiresAt:Date.now()+60000});
    const encrypted=encryptCommunityAttachment(bytes,"c1",id);
    global.fetch=async()=>{
      h.seedKv("community:c1",{id:"c1",memberIds:[],adminIds:[],announcements:[]});
      return new Response(new Uint8Array(encrypted),{headers:{"content-length":String(encrypted.length)}});
    };
    const response=await announcements.GET(request(id),context);
    assert.equal(response.status,403);
    assert.notEqual(await response.text(),bytes.toString());
  } finally {
    global.fetch=oldFetch;
    if(oldKey===undefined) delete process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY; else process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY=oldKey;
  }
});

test("community attachment upload: competing request cannot upload while the lease is held", async () => {
  h.reset();
  h.seedKv("community:c1",{id:"c1",memberIds:["owner"],adminIds:["owner"],ownerId:"owner",groupIds:[],announcements:[]});
  const requestId="v1-"+Date.now()+"-abcdefghijklmnopqrstu";
  const lease="community:c1:broadcast:owner:"+requestId+":upload-lease";
  h.seedKv(lease,"another-worker",{ttlSeconds:120});
  const form=new FormData();
  form.append("text","QA");
  form.append("requestId",requestId);
  form.append("file",new File([bytes],"notes.txt",{type:"text/plain"}));
  const response=await announcements.POST(new Request("http://localhost/api/community/c1/announcements",{method:"POST",body:form}),context);
  assert.equal(response.status,409);
  assert.match((await response.json()).message,/already in progress/);
  assert.equal(h.getKv(lease),"another-worker");
  assert.equal(h.pusherEvents.length,0);
});

test("community request body: actual bytes are bounded even without a reliable content-length header",async()=>{
  const {readBoundedCommunityBody,CommunityBodyTooLarge}=h.loadRoute("src/lib/community-attachment.ts");
  const make=(body,headers={})=>new Request("http://localhost",{method:"POST",body,headers});
  assert.deepEqual(Buffer.from(await readBoundedCommunityBody(make("1234"),4)),Buffer.from("1234"));
  await assert.rejects(readBoundedCommunityBody(make("12345"),4),CommunityBodyTooLarge);
  await assert.rejects(readBoundedCommunityBody(make("12345",{"content-length":"1"}),4),CommunityBodyTooLarge);
  const tooLarge=make("1",{"content-length":"100"});
  await assert.rejects(readBoundedCommunityBody(tooLarge,4),CommunityBodyTooLarge);
  assert.equal(tooLarge.bodyUsed,false);
});

test("community storage: authenticate before bounded decompression and verify the original digest", async t => {
  const { storeCommunityAttachment, readCommunityAttachment } = h.loadRoute("src/lib/community-attachment.ts");
  const blob = require("@vercel/blob");
  const previous = process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY;
  const originalPut = blob.put;
  let encrypted;
  t.after(() => {
    if (previous === undefined) delete process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY;
    else process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY = previous;
    if (originalPut) blob.put = originalPut;
    else delete blob.put;
  });
  process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY = "ab".repeat(32);
  blob.put = async (_, value) => { encrypted = value; return { url: blobUrl }; };
  const bytes = Buffer.from("community announcement\n".repeat(3000));
  const record = await storeCommunityAttachment("c1", id, bytes, validateCommunityAttachment("notes.txt", bytes));
  assert.equal(record.fileSize, bytes.length);
  assert.equal(record.gzipSize + 28, encrypted.length);
  assert.ok(encrypted.length < bytes.length);
  const response = () => new Response(new Uint8Array(encrypted), { headers: { "content-length": String(encrypted.length) } });
  assert.deepEqual(await readCommunityAttachment(response(), record), bytes);
  await assert.rejects(readCommunityAttachment(response(), { ...record, fileSize: bytes.length - 1 }));
  await assert.rejects(readCommunityAttachment(response(), { ...record, digest: "incorrect" }));
  encrypted[encrypted.length - 1] ^= 1;
  await assert.rejects(readCommunityAttachment(response(), record));
});

test("community rollback keeps old compressed announcements readable and writes raw encrypted bytes", async t => {
  const { storeCommunityAttachment, readCommunityAttachment } = h.loadRoute("src/lib/community-attachment.ts");
  const blob = require("@vercel/blob");
  const originalPut = blob.put;
  const key = "NEXT_PUBLIC_ATTACHMENT_COMPRESSION";
  const previous = process.env[key];
  const secret = process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY;
  let encrypted;
  t.after(() => {
    if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    if (secret === undefined) delete process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY;
    else process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY = secret;
    if (originalPut) blob.put = originalPut; else delete blob.put;
  });
  process.env.COMMUNITY_ATTACHMENT_ENCRYPTION_KEY = "cd".repeat(32);
  blob.put = async (_, value) => { encrypted = value; return { url: blobUrl }; };
  const bytes = Buffer.from("read compatibility\n".repeat(1024));
  const save = () => storeCommunityAttachment("c1",id,bytes,validateCommunityAttachment("test.txt",bytes));
  const response = () => new Response(new Uint8Array(encrypted), {headers:{"content-length":String(encrypted.length)}});
  delete process.env[key];
  const old = await save();
  assert.ok(old.gzipSize < bytes.length);
  process.env[key] = "off";
  assert.deepEqual(await readCommunityAttachment(response(), old),bytes);
  const current = await save();
  assert.equal(current.gzipSize,undefined);
  assert.equal(encrypted.length,bytes.length+28);
  delete process.env[key];
  assert.deepEqual(await readCommunityAttachment(response(), current),bytes);
});
