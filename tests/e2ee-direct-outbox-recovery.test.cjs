const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const ts = require("typescript")

// Run the actual composer, receipt validation, FIFO and recovery operations.
// No fixture has a real account, SDK, persistent store or network connection.
const read = name => fs.readFileSync("src/lib/e2ee/" + name + ".ts", "utf8")
const compile = source => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText
const modules = { zod: require("zod"), "@matrix-org/matrix-sdk-crypto-wasm": { RoomId: class {} } }
const load = name => modules[name] || {}
for (const name of ["message-contract", "direct-outbox", "experimental-composer-state", "direct-message-contract", "direct-message-actions", "sas-contract"]) {
  const api = modules["./" + name] = {}
  new Function("require", "exports", compile(read(name)))(load, api)
}
const source = compile(read("browser-enrollment") + `
withRegisteredBrowser = async (_,fn) => f.revoked ? null : fn("scope", f.self, [f.self], f.machine, 1, f.start)
queryPeer = async () => ({context:f.room,devices:[{...f.peer,comparison:f.comparison}]})
experimentalRoomContext = activeDirectRoomContext = async () => f.room
readPins = async () => []
journalRead = async key => structuredClone(f.store.get(key))
journalUpdate = async entries => {
  if(f.storageError)throw Error("storage failure")
  f.transactions.push(entries)
  for(const [key,value] of entries)value===undefined?f.store.delete(key):f.store.set(key,structuredClone(value))
}
directCiphertextRequest = async (...args) => {
  const action=args[6], {eventId,fingerprint}=args[7]
  f.requests.push([action,eventId])
  if(action==="send")return {eventId,sequence:2,duplicate:false}
  if(action!=="receipt")throw Error("Unexpected action")
  if(f.response==="error")throw Error("network error")
  f.onReceipt?.()
  return {state:f.response,eventId,...(f.response==="accepted"?{sequence:1,fingerprint:f.override??fingerprint}:{})}
}
`)
const key = n => Buffer.alloc(32, n).toString("base64").replace(/=+$/, "")
const device = (deviceId, n) => ({deviceId, ed25519:key(n), curve25519:key(n+1)})
const self = {...device("alice-device", 1), revokedAt:null}
const old = device("bob-first", 3), replacement = device("bob-current", 5)
const day = 86400000
function fixture(age = 0, peer = replacement) {
  const start = Date.now()
  const room = {peerAccountId:"bob", roomId:"!chatplus-direct-"+"a".repeat(64)+":chatplus.invalid",
    activationId:"b".repeat(32), generation:"c".repeat(64), activatedAt:start-10*day}
  const session = modules["./sas-contract"].sasSessionIdentity("alice", 1, start)
  const args = ["alice", "bob", room.activationId, session]
  const journalKey = kind => JSON.stringify([kind,"scope",self.deviceId,"bob",room.roomId])
  const out = journalKey("direct-message-out")
  const marker = journalKey("direct-preparation-session")
  const message = {eventId:"a".repeat(32), createdAt:start-age, recipients:[old], ownRecipients:[],
    content:{algorithm:"m.megolm.v1.aes-sha2",ciphertext:"YQ",device_id:self.deviceId,sender_key:self.curve25519,session_id:key(7)}}
  const f = {start, room, self, peer, out, marker, message, store:new Map(), requests:[], transactions:[],
    comparison:"matched", response:"unknown", encryptions:0,
    machine:{encryptRoomEvent:async () => {
      f.encryptions++
      return JSON.stringify({...message.content,session_id:key(8),ciphertext:"Yg"})
    }}}
  f.store.set(out, modules["./direct-outbox"].readDirectOutbox(message))
  f.store.set(marker, {sessionId:key(8), expiresAt:start+3600000, recipients:[peer], ownRecipients:[], sentCount:0})
  f.reload = () => {
    const api = {}
    new Function("require","exports","f","location",source)(load,api,f,{origin:"https://fixture.invalid"})
    f.reconcile = () => api.reconcileDirectPending("alice","bob",room.activationId)
    f.retry = expectedPendingId => api.sendExperimentalMessage("alice","bob",undefined,{directActivationId:room.activationId,expectedPendingId})
    f.inspect = () => api.inspectExperimentalComposer("alice","bob",undefined,room.activationId)
    f.hold = (head,signal = new AbortController().signal) => api.setAsideBlockedDirectMessage(...args,head,signal)
    f.check = head => api.checkSetAsideReceipt(...args,head,new AbortController().signal)
    f.send = (body,id) => api.sendExperimentalMessage("alice","bob",body,{directActivationId:room.activationId,eventId:id,expectedPendingId:body===undefined?message.eventId:undefined})
  }
  f.reload()
  return f
}

for(const [scenario,age,peer] of [["device replacement",0,replacement],["expiry",8*day,old]]) {
  test("explicit recovery after "+scenario+" survives reload and permits only new sends",async () => {
    const f=fixture(age,peer)
    const head=(await f.inspect()).blockedHead
    assert.equal(head.eventId,f.message.eventId)
    await assert.rejects(f.send("new text"),/pending/)
    await assert.rejects(f.send(undefined),/expired|different device roster/)
    assert.equal(f.transactions.length,0)
    assert.equal(await f.hold(head),"held")
    assert.equal(f.transactions.length,1)
    assert.equal(f.transactions[0].length,3)
    assert.equal(f.store.has(f.out),false)
    assert.equal(f.encryptions,0)
    assert.deepEqual(f.requests,[["receipt",head.eventId]])
    const held=[...f.store.values()].find(row=>row.entry)
    assert.deepEqual(held.entry.message,f.message)
    assert.equal(held.fingerprint,head.fingerprint)
    assert.equal(held.expiresAt-held.heldAt,30*day)
    f.reload()
    const ready=await f.inspect()
    assert.equal(ready.kind,"ready")
    assert.equal(ready.held[0].fingerprint,head.fingerprint)
    assert.equal(await f.check(head),"unknown")
    await assert.rejects(f.send(undefined),/changed/)
    await assert.rejects(f.send("cannot reuse",head.eventId),/set aside/)
    const id="d".repeat(32)
    await f.send("second message",id)
    assert.equal(f.encryptions,1)
    assert.deepEqual(f.requests.filter(([action])=>action==="send"),[["send",id]])
    f.response="accepted"
    f.override="1".repeat(64)
    await assert.rejects(f.check(head),/fingerprint/)
    assert.equal((await f.inspect()).held.length,1)
    f.override=undefined
    assert.equal(await f.check(head),"accepted")
    assert.equal((await f.inspect()).held,undefined)
    await assert.rejects(f.check(head))
    assert.equal(f.store.has(f.out),false)
  })
}
test("a late matching receipt takes precedence and preserves the entire tail",async () => {
  const f=fixture()
  const queue=f.store.get(f.out)
  const tail={...queue.entries[0],message:{...f.message,eventId:"f".repeat(32)}}
  queue.entries.push(tail)
  const head=(await f.inspect()).blockedHead
  f.response="accepted"
  assert.equal(await f.hold(head),"accepted")
  assert.deepEqual(f.store.get(f.out).entries,[tail])
  await assert.rejects(f.hold(head))
  assert.equal((await f.inspect()).held,undefined)
  assert.equal(f.requests.length,1)
  f.response="unknown"
  assert.equal(await f.hold((await f.inspect()).blockedHead),"held")
  assert.equal((await f.inspect()).held[0].eventId,tail.message.eventId)
})
test("fresh retry, stale selection, changed trust, unavailable receipts and failed writes preserve the queue",async () => {
  for(const change of [
    f=>{f.peer=old}, f=>{f.comparison="unknown"}, f=>{f.start--}, f=>{f.revoked=true},
    f=>{f.storageError=true},f=>{f.response="error"},f=>{f.response="accepted";f.override="0".repeat(64)},
    f=>{f.store.get(f.out).entries[0].message.content.ciphertext="Yw"},
    (f,c)=>{f.onReceipt=()=>c.abort()},
  ]){
    const f=fixture(),controller=new AbortController()
    const head=(await f.inspect()).blockedHead
    change(f,controller)
    const before=structuredClone(f.store)
    await assert.rejects(f.hold(head,controller.signal))
    assert.deepEqual(f.store,before)
    assert.equal(f.encryptions,0)
    assert.ok(f.requests.every(([action])=>action==="receipt"))
  }
  const fresh=fixture(0,old)
  assert.equal((await fresh.inspect()).kind,"retry")
  assert.equal((await fresh.inspect()).blockedHead,undefined)
})

test("unknown receipts keep the original event until an explicit retry of the selected head", async () => {
  const f = fixture(0,old)
  const queue = f.store.get(f.out)
  const next = {...queue.entries[0],message:{...f.message,eventId:"f".repeat(32)}}
  queue.entries.push(next)
  assert.equal((await f.reconcile()).state,"unknown")
  f.reload()
  assert.equal((await f.reconcile()).state,"deferred")
  await assert.rejects(f.retry(undefined),/Select a queued/)
  await assert.rejects(f.retry(next.message.eventId),/changed/)
  assert.deepEqual(f.requests,[["receipt",f.message.eventId]])
  assert.deepEqual(f.store.get(f.out).entries[0].message,f.message)
  await f.retry(f.message.eventId)
  assert.equal(f.encryptions,0)
  assert.deepEqual(f.store.get(f.out).entries,[next])
  await assert.rejects(f.retry(f.message.eventId),/changed/)
  assert.deepEqual(f.requests,[["receipt",f.message.eventId],["send",f.message.eventId]])
})

test("a failed settlement write preserves the selected ciphertext for a later receipt",async()=>{
  const f=fixture(0,old)
  f.response="accepted"
  f.onReceipt=()=>{f.storageError=true}
  await assert.rejects(f.reconcile(),/storage failure/)
  f.reload()
  assert.deepEqual(f.store.get(f.out).entries[0].message,f.message)
  f.store.get(f.out).entries[0].nextAttemptAt=0
  f.storageError=false
  f.onReceipt=undefined
  assert.equal((await f.reconcile()).state,"accepted")
  assert.equal(f.store.has(f.out),false)
  assert.deepEqual(f.requests,[["receipt",f.message.eventId],["receipt",f.message.eventId]])
})

test("browser lock contention and operation errors reach the caller without rejecting the lock callback", async () => {
  const api = {}
  const failure = new Error("offline")
  let held = true, runs = 0, callbackRejections = 0
  const locks = {request:async (name, options, work) => {
    assert.equal(name, "chatplus-e2ee:scope")
    if (options.ifAvailable) assert.equal(options.signal, undefined)
    else assert.ok(options.signal instanceof AbortSignal)
    try { return await work(held ? null : {name}) }
    catch (error) { callbackRejections++; throw error }
  }}
  const implementation = compile(read("browser-enrollment") + "\nexport { withBrowserLock }")
  new Function("require","exports","navigator",implementation)(load,api,{locks})
  const signal = new AbortController().signal
  const attempt = () => api.withBrowserLock("scope",true,signal,async () => ++runs)
  await assert.rejects(attempt(), /Another encryption operation/)
  assert.equal(runs,0)
  held = false
  await assert.rejects(api.withBrowserLock("scope",false,signal,async () => { throw failure }), error => error === failure)
  assert.equal(callbackRejections,0)
  assert.equal(await attempt(),1)
})

test("a cancelled tab cannot run its queued operation when the account lock is released", async () => {
  const api = {}, owner = new AbortController()
  let runs = 0
  const locks = {request:async (_, options, work) => {
    assert.equal(options.ifAvailable,undefined)
    assert.equal(options.signal.aborted,false)
    owner.abort()
    assert.equal(options.signal.aborted,true)
    return work({name:"chatplus-e2ee:scope"})
  }}
  const implementation = compile(read("browser-enrollment") + "\nexport { withBrowserLock }")
  new Function("require","exports","navigator",implementation)(load,api,{locks})
  await assert.rejects(api.withBrowserLock("scope",false,owner.signal,async () => ++runs),{name:"AbortError"})
  assert.equal(runs,0)
})
