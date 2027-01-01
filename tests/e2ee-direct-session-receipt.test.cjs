const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const ts = require("typescript")

// Run the browser's actual intake, readiness and history paths. Only the
// transport, current device directory, persistence and SDK are test doubles.
const source = fs.readFileSync("src/lib/e2ee/browser-enrollment.ts", "utf8")
const compile = input => ts.transpileModule(input, {
  compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
}).outputText
const browser = compile(source + `
  export { directSessionKey, directSessionEntry, requireDirectSession }
  withRegisteredBrowser = async (_, fn) => fn("scope", f.local, f.devices, f.machine, 1, 0, async () => ({machine: f.machine, commit: entries => f.commit(entries)}), f.priorBefore)
  matchedDiagnosticDevice = async () => ({peer: f.peer, device: {free() {}}, user: "user", context: f.room})
  queryPeer = async () => ({context: f.room, devices: [f.peer], user: "user"})
  directPreparationContext = activeDirectRoomContext = experimentalRoomContext = async () => f.room
  eventRequest = async (...args) => f.request(args[8])
  directCiphertextRequest = async () => ({events: [f.message], nextAfter: 1, hasMore: false})
  verifyIncomingProbe = verifyHistorySignature = pruneJournal = async () => {}
  journalRead = async key => f.store.get(key)
  journalUpdate = async entries => f.commit(entries)
  readPins = async () => []
  signedDistribution = async () => ({})
`)
const deviceContract = {}
new Function("exports", "require", compile(fs.readFileSync("src/lib/e2ee/device-event-contract.ts", "utf8")))(deviceContract, require)
const day = 86400000
function setup() {
  const local = {deviceId: "local-device", curve25519: "l", ed25519: "L", revokedAt: null}
  const peer = {deviceId: "other-device", curve25519: "p", ed25519: "P", comparison: "matched"}
  const room = {roomId: "!chatplus-direct-" + "a".repeat(64) + ":chatplus.invalid",
    activationId: "b".repeat(32), generation: "c".repeat(64), readinessEpoch: "d".repeat(32)}
  const event = {eventId: "e".repeat(32), expiresAt: Date.now() + day, fingerprint: "f".repeat(64), proof: {createdAt: Date.now()}}
  const message = {senderDeviceId: peer.deviceId, senderAccountId: "peer", eventId: "m",
    content: {session_id: "session", sender_key: peer.curve25519}}
  const key = {type: "m.room_key", sender: "user", content: {room_id: room.roomId, session_id: "session",
    algorithm: "m.megolm.v1.aes-sha2", session_key: "never-in-the-journal"}}
  class DecryptedToDeviceEvent {
    encryptionInfo = {senderCurve25519Key: peer.curve25519}
    rawEvent = JSON.stringify(f.incoming)
  }
  const sdk = {DeviceKeyId: class {}, UserId: class {}, DecryptedToDeviceEvent, DeviceLists: class {}, RoomId: class {}, DecryptionSettings: class {}, TrustRequirement: {}}
  const modules = {
    "@matrix-org/matrix-sdk-crypto-wasm": sdk,
    "./device-event-contract": {...deviceContract, validateDeviceInbox: x => x, olmEventContent: () => ({})},
    "./identity-comparison": {comparisonStatus: () => "matched"},
    "./distribution-contract": {validateOwnDeviceDirectory: x => x},
    "./direct-message-contract": {DIRECT_MESSAGE_RETENTION_MS: 30 * day, validateDirectHistory: x => x},
    "./session-readiness": {SESSION_CHALLENGE_TYPE: "challenge", validateSessionChallenge: x => x},
    "./direct-message-actions": {parseDirectPlaintext: x => x},
  }
  const f = {local, peer, room, event, message, devices: [local], incoming: key, store: new Map(), acks: 0, imports: 0, reads: 0,
    request(action) {
      if (action === "pull") return {events: [event]}
      assert.equal(action, "ack")
      this.acks++
      return {state: "acknowledged"}
    },
    commit(entries) {
      for (const [k, v] of entries) v === undefined ? this.store.delete(k) : this.store.set(k, v)
    },
    machine: {
      queryKeysForUsers: () => ({id: "query"}), markRequestAsSent() {},
      receiveSyncChangesMsc4186() { f.imports++; return [new DecryptedToDeviceEvent()] },
      decryptRoomEvent() {
        f.reads++
        const outgoing = message.senderAccountId === (f.actor || "local")
        const sender = outgoing && message.senderDeviceId === local.deviceId ? local : peer
        return {sender: outgoing ? "@u_scope:chatplus.invalid" : "user", senderDevice: sender.deviceId, senderCurve25519Key: sender.curve25519,
          senderClaimedEd25519Key: sender.ed25519, event: JSON.stringify({type: "m.room.message", content: {body: "fixture"}})}
      },
    },
  }
  const api = {}
  new Function("exports", "require", "f", "location", browser)(api, name => modules[name] || {}, f, {origin:"https://fixture.invalid"})
  f.api = api
  f.receive = (prepare = false) => api.receiveDeviceProbes("local", "peer", peer.deviceId, false, undefined, prepare, prepare ? undefined : room.activationId)
  f.page = async () => (await api.readDirectMessagePage("local", "peer", room.activationId, 0)).messages[0]
  f.binding = ["scope", local, "peer", "peer", peer, room, message.content.session_id]
  return f
}

for (const prepare of [true, false]) {
  const phase = prepare ? "prepared" : "active"
  test(phase + " receipt authorizes the exact incoming session and survives an ACK retry", async () => {
    const f = setup()
    assert.equal((await f.page()).status, "unavailable")
    assert.equal(f.reads, 0)
    await f.receive(prepare)
    await f.receive(prepare)
    assert.deepEqual([f.acks, f.imports], [2, 1])
    assert.equal((await f.page()).body, "fixture")
    assert.equal(f.reads, 1)
    assert.ok(!JSON.stringify([...f.store]).includes("never-in-the-journal"))
    f.message.content.session_id = "next-session"
    assert.equal((await f.page()).status, "unavailable")
    assert.equal(f.reads, 1)
  })
  test(phase + " rejected delivery and failed receipt commits leave direct history unavailable", async () => {
    for (const mode of ["room", "transaction"]) {
      const f = setup()
      if (mode === "room") f.incoming.content.room_id = f.room.roomId.replace("-a", "-d")
      else {
        const commit = f.commit.bind(f)
        f.commit = entries => {
          if (entries.length > 1) throw Error("journal unavailable")
          commit(entries)
        }
      }
      await assert.rejects(f.receive(prepare), /Unexpected direct preparation room key|journal unavailable/)
      await assert.rejects(f.receive(prepare), /Interrupted native decryption/)
      assert.equal((await f.page()).body, null)
      assert.deepEqual([f.imports, f.acks, f.reads], [1, 0, 0])
    }
  })
}

test("readiness cannot use a session before the matching direct key receipt", async () => {
  const f = setup()
  f.incoming = {type: "challenge", sender: "user", content: {sessionId: "session",
    readinessEpoch: f.room.readinessEpoch, expiresAt: Date.now() + 10000}}
  await assert.rejects(f.receive(true), /No accepted direct session/)
  assert.deepEqual([f.acks, f.reads], [0, 0])
})

test("session receipts bind both accounts, device key pairs, conversation, generation, activation and session", async () => {
  const f = setup()
  await f.receive()
  const {directSessionKey, requireDirectSession} = f.api
  await requireDirectSession(directSessionKey(...f.binding))
  for (const [i, fields] of [[0], [1, ["deviceId","ed25519","curve25519"]], [2], [3],
    [4, ["deviceId","ed25519","curve25519"]], [5, ["generation","activationId","roomId"]], [6]]) {
    for (const field of fields || [null]) {
      const args = [...f.binding]
      args[i] = field ? {...args[i], [field]: "changed"} : "changed"
      await assert.rejects(requireDirectSession(directSessionKey(...args)), /No accepted direct session/)
    }
  }
})

test("history outlives the transport receipt, malformed and expired entries fail closed", async () => {
  const f = setup()
  const {directSessionKey, directSessionEntry, requireDirectSession} = f.api
  const key = directSessionKey(...f.binding)
  const entry = age => directSessionEntry(key, f.event.fingerprint, Date.now() - age * day)[1]
  f.store.set(key, entry(29))
  await requireDirectSession(key)
  for (const invalid of [null, {}, entry(40), entry(-1), {...entry(1), fingerprint: ""},
    {...entry(1), version: 2}, {...entry(1), expiresAt: Number.MAX_SAFE_INTEGER}]) {
    f.store.set(key, invalid)
    await assert.rejects(requireDirectSession(key), /No accepted direct session/)
  }
})

test("only this browser's own messages omit inbound receipt checks", async () => {
  const f = setup()
  f.message.senderAccountId = "local"
  f.devices.push({...f.peer, revokedAt: null})
  assert.equal((await f.page()).status, "unavailable")
  assert.equal(f.reads, 0)
  await f.api.receiveDeviceProbes("local", "local", f.peer.deviceId, false, "peer", false, f.room.activationId)
  assert.equal((await f.page()).body, "fixture")
  f.message.senderDeviceId = f.local.deviceId
  f.message.content.sender_key = f.local.curve25519
  assert.equal((await f.page()).body, "fixture")
  assert.equal(f.reads, 2)
})

test("a peer with the same device ID as this browser still requires a receipt", async () => {
  const f = setup()
  f.peer.deviceId = f.message.senderDeviceId = f.local.deviceId
  assert.equal((await f.page()).status, "unavailable")
  assert.equal(f.reads, 0)
  await f.receive()
  assert.equal((await f.page()).body, "fixture")
})

function olderMessage() {
  const {generateKeyPairSync,sign}=require("node:crypto")
  const pair=generateKeyPairSync("ed25519")
  const sender=setup(), receiver=setup()
  sender.local.ed25519=receiver.peer.ed25519=Buffer.from(pair.publicKey.export({format:"jwk"}).x,"base64url").toString("base64").replace(/=+$/, "")
  sender.actor="peer"
  sender.local.deviceId=receiver.peer.deviceId
  sender.local.curve25519=receiver.peer.curve25519
  sender.machine.sign=async statement=>({getSignature:()=>({toBase64:()=>sign(null,Buffer.from(statement),pair.privateKey).toString("base64").replace(/=+$/,"")})})
  const now=Date.now()
  for (const f of [sender,receiver]){
    f.priorBefore=now
    f.room.activatedAt=now-30000
    Object.assign(f.message,{activationId:f.room.activationId,senderAccountId:"peer",peerAccountId:"local",
      createdAt:now-12000,queuedAt:now-11000,proof:{timestamp:now-12000},expiresAt:now+day,fingerprint:"a".repeat(64)})
  }
  // Both sides use the same sender and recipient identities on the wire.
  const read=async()=> (await sender.api.readDirectMessagePage("peer","local",sender.room.activationId,0)).messages[0]
  const issue=async()=>sender.api.confirmEarlierMessage("peer","local",sender.room.activationId,0,(await read()).id,"issue","",new AbortController().signal)
  const obtain=async code=>receiver.api.confirmEarlierMessage("local","peer",receiver.room.activationId,0,(await receiver.page()).id,"obtain",code,new AbortController().signal)
  return {sender,receiver,issue,obtain,read}
}
test("an original-device confirmation restores only the selected earlier message, never a session",async()=>{
  const {receiver,read,issue,obtain}=olderMessage()
  assert.equal((await read()).priorConfirmation,"issue")
  assert.equal((await receiver.page()).priorConfirmation,"obtain")
  const code=await issue()
  assert.equal(code.length,86)
  await assert.rejects(obtain("a".repeat(86)),/Unable to confirm/)
  assert.equal(receiver.reads,0)
  assert.equal(await obtain(code),"confirmed")
  assert.equal((await receiver.page()).body,"fixture")
  assert.deepEqual([...receiver.store.keys()].map(k=>JSON.parse(k)[0]),["prior-message-v1"])
  receiver.message.fingerprint="b".repeat(64)
  await assert.rejects(obtain(code),/Unable to confirm/)
  assert.equal((await receiver.page()).body,null)
  assert.equal(receiver.reads,2)
})
test("fresh installs and deliveries after the upgrade never use earlier-message confirmations",async()=>{
  const {receiver,issue,obtain}=olderMessage()
  const code=await issue()
  const cutoff=receiver.priorBefore
  receiver.priorBefore=undefined
  await assert.rejects(obtain(code),/Unable to confirm/)
  receiver.priorBefore=cutoff
  receiver.message.proof.timestamp=cutoff
  await assert.rejects(obtain(code),/Unable to confirm/)
  assert.equal(receiver.reads,0)
})
test("an earlier confirmation is invalid across activation, identity and room changes",async()=>{
  const {receiver,issue,obtain}=olderMessage()
  const code=await issue()
  for(const [record,field] of [[receiver.room,"activationId"],[receiver.room,"generation"],
    [receiver.room,"roomId"],[receiver.message,"eventId"],[receiver.message,"peerAccountId"],
    [receiver.peer,"ed25519"]]){
    const original=record[field]
    record[field]="changed"
    await assert.rejects(obtain(code),/Unable to confirm/)
    record[field]=original
  }
  assert.equal(receiver.reads,0)
})
