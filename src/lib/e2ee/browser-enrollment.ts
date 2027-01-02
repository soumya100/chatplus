"use client"

import { directDraftKeys } from "../offline-message-queue"
import { rememberDirectPolicy } from "./chat-status-contract"

import { validateEnrollmentStatement, type EnrollmentPublicIdentity, type EnrollmentChallenge } from "./enrollment-contract"
import { comparePublicIdentity, publicIdentityCode, comparisonStatus, type IdentityPin } from "./identity-comparison"
import { distributionStatement, validateDeviceQuery, validateOwnDeviceDirectory, validatePrekeyClaim, type DistributionProof } from "./distribution-contract"
import {sasSessionIdentity,sasEffectiveExpiry,matchesSasComparison,sasComparisonBinding,extractSasEvent,sasRequestSchema,sasStatement,sasEventIdentity,validateSasPull,reconstructSasSend,sasQueueReceipt,type SasProof,type SasEvent,type QueuedSas} from "./sas-contract"
import { consentRequestSchema,consentStatement,consentStatusSchema,type ConsentProof,type ConsentStatus } from "./consent-contract"
import { experimentalMessageRequestSchema, experimentalMessageStatement, experimentalMessageIdentity, experimentalRoomInput, experimentalRoomContextSchema, megolmCiphertextSchema, testMessageContent, validateExperimentalHistory, reconstructExperimentalSend, EXPERIMENTAL_MESSAGE_RETENTION_MS, type ExperimentalMessageProof, type ExperimentalSend, type ExperimentalHistoryEvent } from "./message-contract"
import { SESSION_CHALLENGE_TYPE,SESSION_RECEIPT_TYPE,SESSION_CHALLENGE_TTL_MS,sessionChallengeMetadata,sessionSecretSchema,sessionEvidenceSchema,sessionCommitmentInput,sameSession,validateSessionChallenge,sessionEvidenceCurrent,sessionConfirmationCurrent,sessionConfirmationStatement,sessionConfirmationSchema,signedSessionReceiptSchema,type SessionConfirmation,type SessionEvidence,type SessionSecret } from "./session-readiness"
import { roomKeyRecoveryDecision,type RoomKeyPacketProgress,type RoomKeyBatchStage } from "./room-key-recovery"
import {prepareNativeOlmClaim,type OlmClaimIntent} from "./olm-claim-recovery"
import {experimentalComposerState,directRotationNeeded,directMaintenanceDecision,type BlockedDirectHead,type ExperimentalComposerState} from "./experimental-composer-state"
import {heldDirectIndex,readDirectOutbox,appendDirectOutbox,removeDirectHead,reserveDirectAttempt,canAppendDirectOutbox,type DirectOutbox} from "./direct-outbox"
import {makeDirectPlaintext,parseDirectPlaintext,type DirectAction,type DirectReference} from "./direct-message-actions"
import {DIRECT_MESSAGE_RETENTION_MS,directRoomInput,directRoomContextSchema,directMessageRequestSchema,directMessageStatement,directMessageIdentity,reconstructDirectSend,validateDirectHistory,directReceiptSchema,type DirectSend,type DirectRoomContext,type DirectMessageProof,type DirectHistoryEvent} from "./direct-message-contract"
import { DEVICE_PROBE_TYPE, DEVICE_EVENT_RETENTION_MS, deviceProbeContent, deviceEventStatement, deviceEventIdentity, deviceEventRequestSchema, validateDeviceInbox, reconstructSendProof, olmEventContent, extractOlmEnvelope, validateMultiAccountRoomKeyPackets, validateTestRoomKey, validateDirectPreparationRoomKey, type DeviceEventProof, type DeviceEnvelope, type QueuedDeviceEvent } from "./device-event-contract"

import { activeStoreName, copyForIntake, retirePending, type DeviceStore as LocalDevice } from "./native-intake"
type RemoteDevice = EnrollmentPublicIdentity & { revokedAt: number | null }
const DB_NAME = "chatplus-e2ee-local-devices"
const STORE = "identities"
const COMPARISONS = "identity-comparisons"
const EVENT_JOURNAL = "device-event-journal"

const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
async function accountScope(accountId: string) {
  if (!window.isSecureContext || !crypto.subtle || !window.indexedDB || !navigator.locks) throw new Error("This browser does not support secure enrollment storage and locking.")
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([location.origin, accountId])))))
}
// Version 4 is a one-way writer fence for the multi-message outbox.
// A v3 tab must never interpret a FIFO journal as a single ciphertext.
// Preserve the old outbox and tag only pre-existing identities at upgrade.
function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    // Version 5 fences clients unaware of the active SDK store selector.
    const request = indexedDB.open(DB_NAME, 5)
    let abandoned = false
    request.onupgradeneeded = event => {
      if (abandoned) { request.transaction?.abort(); return }
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, { keyPath: "scope" })
      else if (event.oldVersion > 0 && event.oldVersion < 5) {
        // Only identities present at upgrade can request a new sender
        // confirmation for earlier signed ciphertext. Never infer a session.
        const before = Date.now()
        const cursor = request.transaction?.objectStore(STORE).openCursor()
        if (!cursor) throw Error("Missing storage upgrade transaction.")
        cursor.onsuccess = () => {
          const item = cursor.result
          if (item) { item.update({...item.value, priorHistoryBefore: before}); item.continue() }
        }
      }
      if (!request.result.objectStoreNames.contains(COMPARISONS)) request.result.createObjectStore(COMPARISONS)
      if (!request.result.objectStoreNames.contains(EVENT_JOURNAL)) request.result.createObjectStore(EVENT_JOURNAL)
    }
    request.onsuccess = () => {
      const db = request.result
      // A rejected blocked request may still complete asynchronously.
      if (abandoned) { db.close(); return }
      db.onversionchange = () => db.close()
      resolve(db)
    }
    request.onerror = () => reject(new Error(request.error?.name === "VersionError"
      ? "Encryption storage requires a newer ChatPlus version. Reload all ChatPlus tabs; do not clear browser data."
      : "Unable to access local encryption storage."))
    request.onblocked = () => {
      abandoned = true
      reject(new Error("Close other ChatPlus tabs and retry. Do not clear encryption storage."))
    }
  })
}
async function localRecord(scope: string, create: boolean): Promise<LocalDevice | null> {
  const db = await openDatabase()
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, create ? "readwrite" : "readonly")
      const store = transaction.objectStore(STORE)
      const get = store.get(scope)
      let result: LocalDevice | null = null
      get.onsuccess = () => {
        result = get.result || null
        if (result && (result.scope !== scope || !/^[a-f0-9]{32}$/.test(result.deviceId) || !/^[a-f0-9]{64}$/.test(result.storeSecret))) { transaction.abort(); return }
        if (!result && create) {
          result = { scope, deviceId: hex(crypto.getRandomValues(new Uint8Array(16))), storeSecret: hex(crypto.getRandomValues(new Uint8Array(32))) }
          store.add(result)
        }
      }
      transaction.oncomplete = () => resolve(result)
      transaction.onabort = transaction.onerror = () => reject(new Error("Unable to persist local device identity."))
    })
  } finally { db.close() }
}
async function request(body?: object, signal?: AbortSignal) {
  const response = await fetch("/api/e2ee/devices", {
    cache: "no-store", credentials: "same-origin", signal,
    ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  })
  const data = await response.json()
  if (!response.ok) throw new Error(data.message || "Device enrollment failed.")
  return data
}

// No registration on page load. Private SDK state and its randomly generated
// store passphrase stay in this origin's IndexedDB. This is NOT protection
// against malicious same-origin scripts or a compromised browser profile.
export async function enrollCurrentBrowser(accountId: string, name: string): Promise<EnrollmentPublicIdentity> {
  const label = name.trim()
  if (!label || label.length > 64) throw new Error("Enter a device name up to 64 characters.")
  const scope = await accountScope(accountId)
  return navigator.locks.request("chatplus-e2ee:" + scope, async () => {
    const directory = await request()
    if (directory.enabled !== true || directory.accountId !== accountId || !Array.isArray(directory.devices)) throw new Error("Encryption enrollment is not available for this account.")
    const record = await localRecord(scope, true)
    if (!record) throw new Error("Local device identity is unavailable.")
    // The account mapping is deterministic, origin-scoped and does not use
    // display names/emails as Matrix IDs.
    const sdk = await import("@matrix-org/matrix-sdk-crypto-wasm")
    await sdk.initAsync()
    const matrixUser = "@u_" + scope + ":chatplus.invalid"
    const machine = await sdk.OlmMachine.initialize(new sdk.UserId(matrixUser), new sdk.DeviceId(record.deviceId), activeStoreName(record), record.storeSecret)
    try {
      const identity: EnrollmentPublicIdentity = {
        deviceId: record.deviceId, name: label,
        ed25519: machine.identityKeys.ed25519.toBase64(), curve25519: machine.identityKeys.curve25519.toBase64(),
      }
      const existing = (directory.devices as RemoteDevice[]).find(device => device.deviceId === record.deviceId)
      if (existing) {
        if (existing.revokedAt !== null) throw new Error("This browser identity is revoked. Do not reuse it.")
        if (existing.ed25519 !== identity.ed25519 || existing.curve25519 !== identity.curve25519) throw new Error("The registered device keys differ from local keys. Enrollment stopped.")
        return { ...identity, name: existing.name }
      }
      const challenge: EnrollmentChallenge = await request({ action: "challenge", device: identity })
      const statement = validateEnrollmentStatement(challenge, accountId, location.origin, identity)
      const signatures = await machine.sign(statement)
      const signature = signatures.getSignature(new sdk.UserId(matrixUser), new sdk.DeviceKeyId("ed25519:" + record.deviceId))
      if (!signature) throw new Error("Unable to sign enrollment challenge.")
      const enrolled = await request({ action: "register", challengeId: challenge.challengeId, signature: signature.toBase64() })
      if (enrolled.success !== true || enrolled.trust !== "unverified") throw new Error("Unexpected registration result.")
      return identity
    } finally { machine.close() }
  })
}

type IdentitySnapshot = { localIdentity: EnrollmentPublicIdentity | null; code: string; comparisons: Record<string, ReturnType<typeof comparisonStatus>> }

async function readPins(scope: string, deviceId: string, peerScope?: string): Promise<IdentityPin[]> {
  const db = await openDatabase()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(COMPARISONS, "readonly")
      const get = tx.objectStore(COMPARISONS).get(peerScope ? JSON.stringify([scope, deviceId, peerScope]) : JSON.stringify([scope, deviceId]))
      get.onsuccess = () => resolve(Array.isArray(get.result) ? get.result : [])
      get.onerror = () => reject(new Error("Unable to load local identity comparisons."))
    })
  } finally { db.close() }
}
async function writePins(scope: string, deviceId: string, pins: IdentityPin[], peerScope?: string) {
  const db = await openDatabase()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(COMPARISONS, "readwrite")
      tx.objectStore(COMPARISONS).put(pins, peerScope ? JSON.stringify([scope, deviceId, peerScope]) : JSON.stringify([scope, deviceId]))
      tx.oncomplete = () => resolve()
      tx.onabort = tx.onerror = () => reject(new Error("Unable to save local identity comparisons."))
    })
  } finally { db.close() }
}

type JournalEntries = readonly (readonly [string,unknown])[]
type BeginIntake = () => Promise<{machine: Machine; commit: (entries: JournalEntries) => Promise<void>}>

// Persist the reservation first. On interruption, only the last committed
// store can be reopened. Cleanup always re-reads the durable selector.
async function clearDetachedStore(scope: string) {
  const state = await localRecord(scope, false)
  if (!state || state.pending === undefined) return
  await retirePending(state)
  await journalUpdate([], {from: state, to: {...state, pending: undefined}})
}

// Keep the Web Lock callback fulfilled even on contention. Some browsers
// report its rejection separately from the caller's handled request promise.
// Surface failures to the caller after the lock has been released.
async function withBrowserLock<T>(scope:string,exclusiveNow:boolean,signal:AbortSignal|undefined,work:()=>Promise<T>):Promise<T>{
  signal?.throwIfAborted()
  // A visible direct chat can briefly queue a receipt, read or explicit retry
  // behind another tab. A timed-out request must never run later.
  const options:LockOptions = exclusiveNow ? {ifAvailable:true}
    : signal ? {signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])} : {}
  const outcome=await navigator.locks.request("chatplus-e2ee:"+scope,options,async lock=>{
    if(!lock)return {ok:false as const,error:Error("Another encryption operation or verification is active. Close it and retry.")}
    try{
      signal?.throwIfAborted()
      return {ok:true as const,value:await work()}
    }catch(error){return {ok:false as const,error}}
  })
  if(!outcome.ok)throw outcome.error
  return outcome.value
}

// Read only existing browser identities. Never create a new device or send
// private keys when inspecting/comparing the directory. Require the current
// browser's actual SDK keys to match its active registry entry.
async function withRegisteredBrowser<T>(accountId: string, fn: (scope: string, identity: EnrollmentPublicIdentity, devices: RemoteDevice[], machine: import("@matrix-org/matrix-sdk-crypto-wasm").OlmMachine, authVersion: number, authenticatedAt: number, beginIntake: BeginIntake, priorHistoryBefore?: number) => Promise<T>, exclusiveNow=false, signal?:AbortSignal): Promise<T | null> {
  const scope = await accountScope(accountId)
  return withBrowserLock(scope,exclusiveNow,signal,async () => {
    signal?.throwIfAborted()
    const directory = await request(undefined,signal)
    signal?.throwIfAborted()
    if (directory.enabled !== true || directory.accountId !== accountId || !Array.isArray(directory.devices)) throw new Error("Encryption registry is unavailable for this account.")
    const devices = directory.devices as RemoteDevice[]
    const record = await localRecord(scope, false)
    if (!record) return null
    const own = devices.find(device => device.deviceId === record.deviceId)
    if (!own || own.revokedAt !== null) return null
    const sdk = await import("@matrix-org/matrix-sdk-crypto-wasm")
    await sdk.initAsync()
    const start = async (name: string) => {
      const m = await sdk.OlmMachine.initialize(new sdk.UserId("@u_" + scope + ":chatplus.invalid"), new sdk.DeviceId(record.deviceId), name, record.storeSecret)
      const identity = {ed25519: m.identityKeys.ed25519.toBase64(), curve25519: m.identityKeys.curve25519.toBase64()}
      if (own.ed25519 !== identity.ed25519 || own.curve25519 !== identity.curve25519) {
        m.close()
        throw Error("Local browser keys do not match the registry. Verification stopped.")
      }
      m.roomKeyRequestsEnabled = false
      m.roomKeyForwardingEnabled = false
      return m
    }
    const identity = {deviceId: record.deviceId, name: own.name, ed25519: own.ed25519, curve25519: own.curve25519}
    if (record.pending !== undefined) await clearDetachedStore(scope)
    let machine: Machine | undefined = await start(activeStoreName(record))
    let staged = false
    const beginIntake: BeginIntake = async () => {
      signal?.throwIfAborted()
      machine?.close()
      machine = undefined
      if (staged) await clearDetachedStore(scope)
      const current = await localRecord(scope, false)
      if (!current || current.deviceId !== record.deviceId || current.pending !== undefined) throw Error("Device store changed.")
      const reserved = {...current, pending: hex(crypto.getRandomValues(new Uint8Array(16)))}
      activeStoreName(reserved)
      await journalUpdate([], {from: current, to: reserved})
      staged = true
      const candidate = await start(await copyForIntake(reserved))
      machine = candidate
      signal?.throwIfAborted()
      return {machine: candidate, commit: async entries => {
        signal?.throwIfAborted()
        if (machine !== candidate) throw Error("Stale device intake.")
        const next = {...reserved, active: reserved.pending, pending: reserved.active}
        await journalUpdate(entries, {from: reserved, to: next})
      }}
    }
    try {
      return await fn(scope, identity, devices, machine, directory.authVersion, directory.authenticatedAt, beginIntake, record.priorHistoryBefore)
    } finally {
      machine?.close()
      if (staged) await clearDetachedStore(scope)
    }
  })
}

export async function inspectBrowserIdentity(accountId: string): Promise<IdentitySnapshot> {
  return await withRegisteredBrowser(accountId, async (scope, identity, devices) => {
    const pins = await readPins(scope, identity.deviceId)
    const comparisons = Object.fromEntries(devices.filter(device => device.deviceId !== identity.deviceId).map(device => [device.deviceId, comparisonStatus(device, pins.find(pin => pin.deviceId === device.deviceId))]))
    return { localIdentity: identity, code: publicIdentityCode(scope, identity), comparisons }
  }) ?? { localIdentity: null, code: "", comparisons: {} }
}

export async function saveIdentityComparison(accountId: string, targetId: string, code: string) {
  const result = await withRegisteredBrowser(accountId, async (scope, identity, devices) => {
    const target = devices.find(device => device.deviceId === targetId)
    if (!target) throw new Error("Device registration not found.")
    const pins = await readPins(scope, identity.deviceId)
    const previous = pins.find(pin => pin.deviceId === targetId)
    const pin = comparePublicIdentity(scope, identity.deviceId, target, code, previous)
    await writePins(scope, identity.deviceId, [...pins.filter(item => item.deviceId !== targetId), pin])
    return true
  })
  if (!result) throw new Error("Register this browser before comparing identities.")
}

export async function forgetIdentityComparison(accountId: string, targetId: string) {
  const result = await withRegisteredBrowser(accountId, async (scope, identity) => {
    const pins = await readPins(scope, identity.deviceId)
    await writePins(scope, identity.deviceId, pins.filter(pin => pin.deviceId !== targetId))
    return true
  })
  if (!result) throw new Error("Register this browser before managing comparisons.")
}


// Publish only the SDK's pending initial public-key request. Never acknowledge
// an upload locally until the server has durably accepted the signed bundle.
export async function publishBrowserInitialKeys(accountId: string) {
  const result = await withRegisteredBrowser(accountId, async (_scope, identity, _devices, machine) => {
    const sdk = await import("@matrix-org/matrix-sdk-crypto-wasm")
    const pending = (await machine.outgoingRequests()).find(req => req instanceof sdk.KeysUploadRequest)
    if (!pending) return "No pending key upload."
    if (!(pending instanceof sdk.KeysUploadRequest) || !pending.id) throw new Error("Invalid SDK key request.")
    const bundle = JSON.parse(pending.body)
    if (bundle.device_keys?.device_id !== identity.deviceId || !Object.keys(bundle.one_time_keys || {}).length) throw new Error("Only initial device-key publication is supported. Replenishment is not active.")
    const response = await fetch("/api/e2ee/keys", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" }, body: pending.body })
    const data = await response.json()
    if (!response.ok) throw new Error(data.message || "Unable to publish initial keys.")
    const remaining = data.one_time_key_counts?.signed_curve25519
    if (data.encryptionActive !== false || !Number.isInteger(remaining) || remaining < 0 || remaining > 100) throw new Error("Unexpected key publication response.")
    await machine.markRequestAsSent(pending.id, pending.type, JSON.stringify({ one_time_key_counts: data.one_time_key_counts }))
    return "Initial public keys published. Message encryption remains inactive."
  })
  if (result === null) throw new Error("Register this browser first.")
  return result
}

type Machine = import("@matrix-org/matrix-sdk-crypto-wasm").OlmMachine
export type PeerDevice = EnrollmentPublicIdentity & { comparison: ReturnType<typeof comparisonStatus> }

async function signedDistribution(machine: Machine, scope: string, accountId: string, authVersion: number, senderDeviceId: string, targetAccountId: string, generation: string, action: "query" | "claim", targetDeviceId?: string, signal?:AbortSignal): Promise<unknown> {
  if (!Number.isSafeInteger(authVersion) || authVersion < 0 || !/^[A-Za-z0-9_-]{1,128}$/.test(targetAccountId) || (targetAccountId===accountId&&(generation!==""||(action==="claim"&&targetDeviceId===senderDeviceId)))) throw new Error("Invalid target account or session.")
  const sdk = await import("@matrix-org/matrix-sdk-crypto-wasm")
  const proof: DistributionProof = { action, senderDeviceId, targetAccountId, generation, timestamp: Date.now(), nonce: hex(crypto.getRandomValues(new Uint8Array(32))), ...(targetDeviceId ? { targetDeviceId } : {}) }
  const statement = distributionStatement(location.origin, accountId, authVersion, proof)
  const signature = (await machine.sign(statement)).getSignature(new sdk.UserId("@u_" + scope + ":chatplus.invalid"), new sdk.DeviceKeyId("ed25519:" + senderDeviceId))
  if (!signature) throw new Error("Unable to sign key request.")
  const response = await fetch("/api/e2ee/key-distribution", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...proof, signature: signature.toBase64() }), signal })
  const data = await response.json()
  if (!response.ok) throw new Error(data.message || "Key distribution unavailable.")
  return data
}

async function queryPeer(machine: Machine, scope: string, identity: EnrollmentPublicIdentity, accountId: string, authVersion: number, target: string, signal?:AbortSignal) {
  signal?.throwIfAborted()
  const sdk = await import("@matrix-org/matrix-sdk-crypto-wasm")
  const peerScope = await accountScope(target)
  const user = "@u_" + peerScope + ":chatplus.invalid"
  const context=await experimentalRoomContext(accountId,target,signal)
  const raw = await signedDistribution(machine, scope, accountId, authVersion, identity.deviceId, target, context.generation, "query",undefined,signal)
  signal?.throwIfAborted()
  const result = validateDeviceQuery(raw, user)
  const pending = machine.queryKeysForUsers([new sdk.UserId(user)])
  if (!pending.id) throw new Error("Missing SDK query request.")
  await machine.markRequestAsSent(pending.id, pending.type, JSON.stringify(result))
  const pins = await readPins(scope, identity.deviceId, peerScope)
  const devices: PeerDevice[] = []
  for (const [deviceId, bundle] of Object.entries(result.device_keys[user])) {
    const device = await machine.getDevice(new sdk.UserId(user), new sdk.DeviceId(deviceId))
    if (!device || device.ed25519Key?.toBase64() !== bundle.keys["ed25519:" + deviceId] ||
        device.curve25519Key?.toBase64() !== bundle.keys["curve25519:" + deviceId]) throw new Error("SDK rejected peer identity.")
    const entry = { deviceId, name: deviceId, ed25519: bundle.keys["ed25519:" + deviceId], curve25519: bundle.keys["curve25519:" + deviceId], revokedAt: null }
    devices.push({ ...entry, comparison: comparisonStatus(entry, pins.find(pin => pin.deviceId === deviceId)) })
  }
  return { peerScope, user, devices, pins, context }
}

export async function inspectPeerDevices(accountId: string, target: string): Promise<PeerDevice[]> {
  const result = await withRegisteredBrowser(accountId, async (scope, identity, _devices, machine, version) =>
    (await queryPeer(machine, scope, identity, accountId, version, target)).devices)
  if (!result) throw new Error("Register this browser first.")
  return result
}

export async function comparePeerDevice(accountId: string, target: string, deviceId: string, code: string) {
  const result = await withRegisteredBrowser(accountId, async (scope, identity, _devices, machine, version) => {
    const peer = await queryPeer(machine, scope, identity, accountId, version, target)
    const device = peer.devices.find(item => item.deviceId === deviceId)
    if (!device) throw new Error("Peer device is unavailable.")
    const pin = comparePublicIdentity(peer.peerScope, "", { ...device, revokedAt: null }, code, peer.pins.find(item => item.deviceId === deviceId))
    await writePins(scope, identity.deviceId, [...peer.pins.filter(item => item.deviceId !== deviceId), pin], peer.peerScope)
    return true
  })
  if (!result) throw new Error("Register this browser first.")
}

// Establish Olm sessions only for independently compared devices. Never share
// room keys or send messages in this experimental preparation operation.
const olmClaimKey=(scope:string,deviceId:string,target:string)=>JSON.stringify(["olm-claim-intent",scope,deviceId,target])
async function assertOlmClaimSettled(scope:string,deviceId:string,target:string){
  if(await journalRead<OlmClaimIntent>(olmClaimKey(scope,deviceId,target)))throw new Error("Recover interrupted Olm session preparation before exchanging encrypted events.")
}
export async function preparePeerSessions(accountId: string, target: string,recover=false) {
  const result = await withRegisteredBrowser(accountId, async (scope, identity, _devices, machine, version) => {
    const sdk = await import("@matrix-org/matrix-sdk-crypto-wasm")
    const peer = await queryPeer(machine, scope, identity, accountId, version, target)
    if (!peer.devices.length || peer.devices.some(device => device.comparison !== "matched")) throw new Error("Independently compare every active peer device before preparing sessions.")
    const key=olmClaimKey(scope,identity.deviceId,target)
    const status=await prepareNativeOlmClaim({
      generation:peer.context.generation,recover,
      read:()=>journalRead<OlmClaimIntent>(key),write:intent=>journalWrite(key,intent),
      missing:()=>machine.getMissingSessions([new sdk.UserId(peer.user)]),
      claim:async pending=>{
        const body=JSON.parse(pending.body)
        const requested=body.one_time_keys?.[peer.user]
        if(!requested||Object.keys(body.one_time_keys).length!==1||!Object.keys(requested).length||
          Object.entries(requested).some(([id,algorithm])=>algorithm!=="signed_curve25519"||!peer.devices.some(d=>d.deviceId===id)))throw new Error("SDK requested an unexpected or unverified device.")
        const claimed:Record<string,unknown>=Object.create(null)
        for(const id of Object.keys(requested)){
          const raw=await signedDistribution(machine,scope,accountId,version,identity.deviceId,target,peer.context.generation,"claim",id)
          claimed[id]=validatePrekeyClaim(raw,peer.user,id)
        }
        return JSON.stringify({one_time_keys:{[peer.user]:claimed},failures:{}})
      },
      beforeApply:async()=>{
        const raw=await signedDistribution(machine,scope,accountId,version,identity.deviceId,target,peer.context.generation,"query")
        validateOwnDeviceDirectory(raw,peer.user,peer.devices)
        if(await experimentalRoomId(accountId,target)!==peer.context.roomId)throw new Error("Friendship changed during session preparation.")
        await readinessMaintenance(machine,scope,accountId,version,identity,target,peer.context.generation,"invalidate")
        await journalWrite(JSON.stringify(["test-session",scope,identity.deviceId,target,peer.context.roomId]),undefined)
      },
      apply:(pending,response)=>machine.markRequestAsSent(pending.id!,pending.type,response)
    })
    return status==="already-prepared"?"No missing peer sessions. Recipient decryption is not confirmed.":"Peer sessions prepared. Exchange a fresh room key and confirm recipient decryption."
  })
  if (result === null) throw new Error("Register this browser first.")
  return result
}


// Same-account preparation is separate from peer authorization. The local
// identity comparison pins, not a shared login, authorize sibling sessions.
export async function prepareOwnDeviceSessions(accountId:string,recover=false){
  const result=await withRegisteredBrowser(accountId,async(scope,identity,devices,machine,version)=>{
    const sdk=await import("@matrix-org/matrix-sdk-crypto-wasm")
    const user="@u_"+scope+":chatplus.invalid"
    const active=devices.filter(d=>d.revokedAt===null)
    const siblings=active.filter(d=>d.deviceId!==identity.deviceId)
    if(!siblings.length){
      const key=olmClaimKey(scope,identity.deviceId,accountId)
      if(await journalRead<OlmClaimIntent>(key)){
        if(!recover)throw new Error("Recover interrupted own-device preparation explicitly.")
        await journalWrite(key,undefined)
      }
      return "No other active devices to prepare."
    }
    const pins=await readPins(scope,identity.deviceId)
    if(siblings.some(d=>comparisonStatus(d,pins.find(p=>p.deviceId===d.deviceId))!=="matched"))throw new Error("Independently compare every other active device on your account first.")
    const raw=await signedDistribution(machine,scope,accountId,version,identity.deviceId,accountId,"","query")
    const directory=validateOwnDeviceDirectory(raw,user,active)
    const query=machine.queryKeysForUsers([new sdk.UserId(user)])
    if(!query.id)throw new Error("Missing native own-device query.")
    await machine.markRequestAsSent(query.id,query.type,JSON.stringify(directory))
    for(const d of siblings){
      const device=await machine.getDevice(new sdk.UserId(user),new sdk.DeviceId(d.deviceId))
      if(!device||device.ed25519Key?.toBase64()!==d.ed25519||device.curve25519Key?.toBase64()!==d.curve25519)throw new Error("Native SDK rejected a compared sibling identity.")
    }
    const key=olmClaimKey(scope,identity.deviceId,accountId)
    const status=await prepareNativeOlmClaim({
      generation:"",recover,
      read:()=>journalRead<OlmClaimIntent>(key),write:intent=>journalWrite(key,intent),
      missing:()=>machine.getMissingSessions([new sdk.UserId(user)]),
      claim:async pending=>{
        const body=JSON.parse(pending.body)
        const requested=body.one_time_keys?.[user]
        if(!requested||Object.keys(body.one_time_keys).length!==1||!Object.keys(requested).length||
          Object.entries(requested).some(([id,algorithm])=>algorithm!=="signed_curve25519"||!siblings.some(d=>d.deviceId===id)))throw new Error("Native SDK requested an unexpected or uncompared sibling device.")
        const claimed:Record<string,unknown>=Object.create(null)
        for(const id of Object.keys(requested)){
          const raw=await signedDistribution(machine,scope,accountId,version,identity.deviceId,accountId,"","claim",id)
          claimed[id]=validatePrekeyClaim(raw,user,id)
        }
        return JSON.stringify({one_time_keys:{[user]:claimed},failures:{}})
      },
      beforeApply:async()=>{
        validateOwnDeviceDirectory(await signedDistribution(machine,scope,accountId,version,identity.deviceId,accountId,"","query"),user,active)
      },
      apply:(pending,response)=>machine.markRequestAsSent(pending.id!,pending.type,response)
    })
    return status==="already-prepared"?"No missing own-device sessions. Recipient decryption is not confirmed.":"Compared own-device sessions prepared. Exchange fresh conversation keys and confirm recipient decryption."
  })
  if(result===null)throw new Error("Register this browser first.")
  return result
}


// Foreground maintenance only, after explicit initial publication. Use the
// server's current inventory to drive the SDK, not hand-generated prekeys.
// The per-account Web Lock in withRegisteredBrowser serializes tabs.
export async function replenishBrowserKeys(accountId: string): Promise<string> {
  const result = await withRegisteredBrowser(accountId, async (_scope, identity, _devices, machine) => {
    const sdk = await import("@matrix-org/matrix-sdk-crypto-wasm")
    const status = await fetch("/api/e2ee/keys?deviceId=" + encodeURIComponent(identity.deviceId), { cache: "no-store", credentials: "same-origin" })
    const data = await status.json()
    if (!status.ok) throw new Error(data.message || "Unable to check public key inventory.")
    if (data.encryptionActive !== false || typeof data.published !== "boolean") throw new Error("Unexpected public key status.")
    if (!data.published) return "Publish initial public keys first."
    const count = data.one_time_key_counts?.signed_curve25519
    if (!Number.isInteger(count) || count < 0 || count > 100) throw new Error("Invalid public key inventory.")
    await machine.receiveSyncChanges("[]", new sdk.DeviceLists(), new Map([["signed_curve25519", count]]))
    const pending = (await machine.outgoingRequests()).find(req => req instanceof sdk.KeysUploadRequest)
    if (!pending) return "Public key inventory is up to date (" + count + " available)."
    if (!(pending instanceof sdk.KeysUploadRequest) || !pending.id) throw new Error("Invalid SDK upload request.")
    const upload = JSON.parse(pending.body)
    if (upload.device_keys) return "Retry initial publication before replenishing."
    if (!Object.keys(upload.one_time_keys || {}).length && !Object.keys(upload.fallback_keys || {}).length) throw new Error("Empty SDK upload.")
    const response = await fetch("/api/e2ee/keys", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deviceId: identity.deviceId, upload }) })
    const reply = await response.json()
    if (!response.ok) throw new Error(reply.message || "Public key replenishment failed.")
    const remaining = reply.one_time_key_counts?.signed_curve25519
    if (reply.encryptionActive !== false || !Number.isInteger(remaining) || remaining < 0 || remaining > 100) throw new Error("Invalid replenishment acknowledgement.")
    await machine.markRequestAsSent(pending.id, pending.type, JSON.stringify({ one_time_key_counts: reply.one_time_key_counts }))
    return "Public key inventory refreshed (" + remaining + " available)."
  })
  if (result === null) throw new Error("Register this browser first.")
  return result
}


type PendingProbe = { eventId: string; createdAt: number; envelope: DeviceEnvelope }
type ProbeReceipt = { fingerprint: string; expiresAt: number; response?: PendingProbe }
type InboundIntent = { fingerprint:string; expiresAt:number; state:"processing" }
// The SDK may persist a room key before returning its event to ChatPlus.
// Only the transaction committing the validated event receipt may authorize
// direct reads. Store public binding metadata only, never the room key.
// A preparation and its activated room deliberately share this identity.
type DirectSessionContext = Pick<DirectRoomContext, "generation" | "activationId" | "roomId">
type DirectSessionDevice = Pick<EnrollmentPublicIdentity, "deviceId" | "ed25519" | "curve25519">
type DirectSessionReceipt = { version: 1; fingerprint: string; acceptedAt: number; expiresAt: number }

// Allow key delivery, the sender's one-hour rotation window and the full
// history lifetime. The seven-day transport receipt alone expires too early.
const DIRECT_SESSION_RECEIPT_MS = DEVICE_EVENT_RETENTION_MS + 3_600_000 + DIRECT_MESSAGE_RETENTION_MS

function directSessionKey(scope: string, local: DirectSessionDevice, conversationPeer: string,
  senderAccount: string, sender: DirectSessionDevice, room: DirectSessionContext, sessionId: string) {
  return JSON.stringify(["direct-in-session-v1", scope, local.deviceId, local.ed25519, local.curve25519,
    conversationPeer, senderAccount, sender.deviceId, sender.ed25519, sender.curve25519,
    room.generation, room.activationId, room.roomId, sessionId])
}

function directSessionEntry(key: string, fingerprint: string, now = Date.now()): readonly [string, DirectSessionReceipt] {
  return [key, {version: 1, fingerprint, acceptedAt: now, expiresAt: now + DIRECT_SESSION_RECEIPT_MS}]
}

async function requireDirectSession(key: string) {
  const receipt = await journalRead<DirectSessionReceipt>(key)
  const now = Date.now()
  if (receipt?.version !== 1 || typeof receipt.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(receipt.fingerprint) ||
      !Number.isSafeInteger(receipt.acceptedAt) || receipt.acceptedAt <= 0 || receipt.acceptedAt > now ||
      receipt.expiresAt !== receipt.acceptedAt + DIRECT_SESSION_RECEIPT_MS || receipt.expiresAt <= now) {
    throw new Error("No accepted direct session for this device. Retrieve direct keys or request a fresh session.")
  }
}

async function journalRead<T>(key: string): Promise<T | undefined> {
  const db = await openDatabase()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(EVENT_JOURNAL, "readonly")
      const req = tx.objectStore(EVENT_JOURNAL).get(key)
      req.onsuccess = () => resolve(req.result as T | undefined)
      req.onerror = () => reject(new Error("Unable to read device-event journal."))
    })
  } finally { db.close() }
}
async function journalUpdate(entries: JournalEntries, swap?: {from: LocalDevice; to: LocalDevice}) {
  const db = await openDatabase()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(swap ? [STORE, EVENT_JOURNAL] : EVENT_JOURNAL, "readwrite",{durability:"strict"})
      const store = tx.objectStore(EVENT_JOURNAL)
      if (swap) {
        const devices = tx.objectStore(STORE)
        const get = devices.get(swap.from.scope)
        get.onsuccess = () => {
          const actual = get.result as LocalDevice | undefined
          if (!actual || actual.deviceId !== swap.from.deviceId || actual.storeSecret !== swap.from.storeSecret ||
              actual.active !== swap.from.active || actual.pending !== swap.from.pending) { tx.abort(); return }
          devices.put(swap.to)
        }
      }
      try {
        for(const [key,value] of entries){
          if (value === undefined) store.delete(key)
          else store.put(value, key)
        }
      } catch (error) {
        // A synchronous put failure must roll back earlier queued writes too.
        tx.abort()
        throw error
      }
      tx.oncomplete = () => resolve()
      tx.onabort = tx.onerror = () => reject(new Error("Unable to persist device-event journal."))
    })
  } finally { db.close() }
}
async function journalWrite(key:string,value:unknown){
  await journalUpdate([[key,value]])
}
async function pruneJournal() {
  const db = await openDatabase()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(EVENT_JOURNAL, "readwrite")
      const cursor = tx.objectStore(EVENT_JOURNAL).openCursor()
      cursor.onsuccess = () => {
        const item = cursor.result
        if (!item) return
        // Pending ciphertext and ambiguous native intents are durable
        // blockers, not disposable cache entries. Expiry must never turn
        // an uncertain send into a fresh encryption or replay.
        let kind:unknown
        try{kind=JSON.parse(String(item.key))[0]}catch{}
        const protectedKind=["legacy-import-out","test-message-out","direct-message-out","test-room-out","direct-preparation-room-out","active-direct-room-out","in-processing"].includes(String(kind))
        const expiry = item.value?.expiresAt ?? Number(item.value?.createdAt) + DEVICE_EVENT_RETENTION_MS
        if (!protectedKind && Number.isFinite(expiry) && expiry <= Date.now()) item.delete()
        item.continue()
      }
      tx.oncomplete = () => resolve()
      tx.onabort = tx.onerror = () => reject(new Error("Unable to maintain device-event journal."))
    })
  } finally { db.close() }
}
async function eventRequest(machine: Machine, scope: string, actor: string, version: number, own: EnrollmentPublicIdentity, target: string, peerId: string, generation: string, action: "send" | "pull" | "ack" | "discard", payload?: {eventId: string; createdAt?: number; envelope?: DeviceEnvelope; fingerprint?:string},conversationAccountId?:string,directPreparationId?:string,directActivationId?:string) {
  if (!Number.isSafeInteger(version) || version < 0) throw new Error("Invalid device session.")
  const sdk = await import("@matrix-org/matrix-sdk-crypto-wasm")
  const proof: DeviceEventProof = { action, deviceId: own.deviceId, peerAccountId: target, peerDeviceId: peerId, generation,
    timestamp: Date.now(), nonce: hex(crypto.getRandomValues(new Uint8Array(32))), ...payload,...(conversationAccountId?{conversationAccountId}:{}),...(directPreparationId?{directPreparationId}:{}),...(directActivationId?{directActivationId}:{}) }
  const signature = (await machine.sign(deviceEventStatement(location.origin, actor, version, proof))).getSignature(new sdk.UserId("@u_" + scope + ":chatplus.invalid"), new sdk.DeviceKeyId("ed25519:" + own.deviceId))
  if (!signature) throw new Error("Unable to sign device event.")
  const signed = deviceEventRequestSchema.parse({ ...proof, signature: signature.toBase64() })
  const response = await fetch("/api/e2ee/device-events", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify(signed) })
  const data = await response.json()
  if (!response.ok) throw new Error(data.message || "Device event request failed.")
  return data
}
const decodeB64 = (value: string) => Uint8Array.from(atob(value), c => c.charCodeAt(0))
async function verifyIncomingProbe(event: QueuedDeviceEvent, peer: PeerDevice) {
  const signed = reconstructSendProof(event)
  const statement = deviceEventStatement(location.origin, event.senderAccountId, event.proof.authVersion, signed)
  const key = await crypto.subtle.importKey("raw", decodeB64(peer.ed25519), { name: "Ed25519" }, false, ["verify"])
  if (!await crypto.subtle.verify("Ed25519", key, decodeB64(event.proof.signature), new TextEncoder().encode(statement))) throw new Error("Device event signature verification failed.")
  const digest = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(deviceEventIdentity(location.origin, event.senderAccountId, signed)))))
  if (digest !== event.fingerprint) throw new Error("Device event fingerprint mismatch.")
}

async function matchedPeer(machine: Machine, scope: string, identity: EnrollmentPublicIdentity, accountId: string, version: number, target: string, targetId: string) {
  const directory = await queryPeer(machine, scope, identity, accountId, version, target)
  const peer = directory.devices.find(device => device.deviceId === targetId && device.comparison === "matched")
  if (!peer) throw new Error("Independently compare this peer device before exchanging diagnostics.")
  const sdk = await import("@matrix-org/matrix-sdk-crypto-wasm")
  const device = await machine.getDevice(new sdk.UserId(directory.user), new sdk.DeviceId(peer.deviceId))
  if (!device || device.ed25519Key?.toBase64() !== peer.ed25519 || device.curve25519Key?.toBase64() !== peer.curve25519) throw new Error("Compared SDK device is unavailable.")
  return { peer, device, user: directory.user, context:directory.context }
}

// For sibling diagnostics, use the exact account registry and independently
// compared local pins. Never pass a self-account through a friendship room.
async function matchedDiagnosticDevice(machine:Machine,scope:string,identity:EnrollmentPublicIdentity,devices:RemoteDevice[],accountId:string,version:number,target:string,targetId:string){
  if(target!==accountId)return matchedPeer(machine,scope,identity,accountId,version,target,targetId)
  const active=devices.filter(d=>d.revokedAt===null)
  const sibling=active.find(d=>d.deviceId===targetId&&d.deviceId!==identity.deviceId)
  const pins=await readPins(scope,identity.deviceId)
  if(!sibling||comparisonStatus(sibling,pins.find(p=>p.deviceId===targetId))!=="matched")throw new Error("Independently compare this sibling device first.")
  const sdk=await import("@matrix-org/matrix-sdk-crypto-wasm")
  const user="@u_"+scope+":chatplus.invalid"
  const directory=validateOwnDeviceDirectory(await signedDistribution(machine,scope,accountId,version,identity.deviceId,accountId,"","query"),user,active)
  const query=machine.queryKeysForUsers([new sdk.UserId(user)])
  if(!query.id)throw new Error("Missing native sibling directory query.")
  await machine.markRequestAsSent(query.id,query.type,JSON.stringify(directory))
  const device=await machine.getDevice(new sdk.UserId(user),new sdk.DeviceId(targetId))
  if(!device||device.ed25519Key?.toBase64()!==sibling.ed25519||device.curve25519Key?.toBase64()!==sibling.curve25519)throw new Error("Compared sibling SDK identity unavailable.")
  const peer:PeerDevice={...sibling,comparison:"matched"}
  return {peer,device,user,context:{peerAccountId:accountId,generation:"",roomId:""}}
}

// Fixed diagnostic payload only. This uses the SDK's native Olm device-event
// encryption; no room key or user message is generated. Persist the exact
// ciphertext before attempting delivery so an HTTP retry never re-encrypts.
export async function sendDeviceProbe(accountId: string, target: string, targetId: string) {
  const result = await withRegisteredBrowser(accountId, async (scope, identity, _devices, machine, version) => {
    await assertOlmClaimSettled(scope,identity.deviceId,target)
    const {peer, device, context} = await matchedDiagnosticDevice(machine,scope,identity,_devices,accountId,version,target,targetId)
    await pruneJournal()
    const {generation}=context
    const key = JSON.stringify(["out", scope, identity.deviceId, target, targetId,generation])
    let pending = await journalRead<PendingProbe>(key)
    if (!pending) {
      const eventId = hex(crypto.getRandomValues(new Uint8Array(16)))
      const content = await device.encryptToDeviceEvent(DEVICE_PROBE_TYPE, {eventId, purpose:"transport-check"})
      pending = {eventId, createdAt: Date.now(), envelope: extractOlmEnvelope(JSON.parse(content), identity.curve25519, peer.curve25519)}
      await journalWrite(key, pending)
    }
    if (pending.envelope.senderKey !== identity.curve25519 || pending.envelope.recipientKey !== peer.curve25519) throw new Error("Pending diagnostic identity changed.")
    const reply = await eventRequest(machine, scope, accountId, version, identity, target, targetId, generation, "send", pending)
    if(reply.state==="discarded"){
      await journalWrite(key,undefined)
      throw new Error("Recipient discarded the interrupted diagnostic. Send a fresh diagnostic.")
    }
    if (reply.state !== "pending" && reply.state !== "acknowledged") throw new Error("Invalid device queue receipt.")
    await journalWrite(key, undefined)
    return "Encrypted diagnostic accepted by the queue. Recipient decryption is not yet confirmed."
  })
  if (result === null) throw new Error("Register this browser first.")
  return result
}

// Only fixed probes and native test-room keys are acknowledged. A receipt is committed locally after
// successful SDK decryption and content/identity validation, before the ACK.
// The selector and receipt commit together. Unpublished work stays detached
// and an interrupted intent always needs explicit recovery.
export async function receiveDeviceProbes(accountId: string, target: string, targetId: string, recoverInterrupted=false,conversationAccountId?:string,directPreparation=false,directActivationId?:string,signal?:AbortSignal) {
  const result = await withRegisteredBrowser(accountId, async (scope, identity, _devices, machine, version, _authenticatedAt, beginIntake) => {
    signal?.throwIfAborted()
    const {peer, user, device: initialDevice, context} = await matchedDiagnosticDevice(machine,scope,identity,_devices,accountId,version,target,targetId)
    initialDevice.free()
    const sibling=target===accountId
    if(conversationAccountId&&(!sibling||conversationAccountId===accountId))throw new Error("Invalid sibling conversation scope.")
    const scopedContext=conversationAccountId?await experimentalRoomContext(accountId,conversationAccountId):context
    const sdk = await import("@matrix-org/matrix-sdk-crypto-wasm")
    await pruneJournal()
    const generation=scopedContext.generation
    const roomPeer=conversationAccountId||target
    const prepared=directPreparation?await directPreparationContext(machine,scope,identity,accountId,version,roomPeer,generation):null
    if(prepared&&directActivationId)throw Error("Conflicting room scopes.")
    const active=directActivationId?await activeDirectRoomContext(accountId,roomPeer,directActivationId,generation):null
    const expectedRoom=active?.roomId||prepared?.roomId||scopedContext.roomId
    const directPreparationId=prepared?.activationId
    const raw = await eventRequest(machine, scope, accountId, version, identity, target, targetId, generation, "pull",undefined,conversationAccountId,directPreparationId,directActivationId)
    const page = validateDeviceInbox(raw, accountId, identity, target, peer,generation,Date.now(),conversationAccountId,directPreparationId,directActivationId)
    let count = 0
    for (const event of page.events) {
      signal?.throwIfAborted()
      await verifyIncomingProbe(event, peer)
      if(active){
        await activeDirectRoomContext(accountId,roomPeer,active.activationId,generation)
      }else if(prepared){
        if((await directPreparationContext(machine,scope,identity,accountId,version,roomPeer,generation)).roomId!==expectedRoom)throw new Error("Direct preparation changed.")
      }else if((!sibling||conversationAccountId)&&await experimentalRoomId(accountId,conversationAccountId||target)!==expectedRoom)throw new Error("Experimental room changed.")
      const key = JSON.stringify(["in", scope, identity.deviceId, target, targetId,generation,event.eventId,...(conversationAccountId?[conversationAccountId]:[]),...(directPreparationId?[directPreparationId]:[]),...(directActivationId?["active",directActivationId]:[])])
      const intentKey=JSON.stringify(["in-processing",scope,identity.deviceId,target,targetId,generation,event.eventId,...(conversationAccountId?[conversationAccountId]:[]),...(directPreparationId?[directPreparationId]:[]),...(directActivationId?["active",directActivationId]:[])])
      let receipt = await journalRead<ProbeReceipt>(key)
      const intent=await journalRead<InboundIntent>(intentKey)
      if ((receipt && receipt.fingerprint !== event.fingerprint)||(intent&&(intent.fingerprint!==event.fingerprint||intent.state!=="processing"||intent.expiresAt!==event.expiresAt))) throw new Error("Conflicting device event identity.")
      if(recoverInterrupted){
        // Recovery is explicit and limited to the first locally recorded
        // ambiguous event. Never discard an unattempted or completed event.
        if(receipt||!intent)continue
        const markerKey=JSON.stringify([prepared||active?"direct-preparation-session":"test-session",scope,identity.deviceId,conversationAccountId||target,expectedRoom])
        if(!sibling||conversationAccountId){
          if(!active)await readinessMaintenance(machine,scope,accountId,version,identity,conversationAccountId||target,generation,"invalidate")
          await journalWrite(markerKey,undefined)
        }
        const discarded=await eventRequest(machine,scope,accountId,version,identity,target,targetId,generation,"discard",{eventId:event.eventId,fingerprint:event.fingerprint},conversationAccountId,directPreparationId,directActivationId)
        if(discarded.state!=="discarded")throw new Error("Invalid interrupted event recovery receipt.")
        await journalWrite(intentKey,undefined)
        return active?"Interrupted active direct key discarded, not acknowledged. Ask the sender to rotate a fresh direct session.":sibling&&!conversationAccountId?"Interrupted sibling diagnostic discarded, not acknowledged. Send a fresh diagnostic.":"Interrupted test event discarded, not acknowledged. Ask the peer to exchange a fresh test room key and repeat session challenges."
      }
      if(!receipt&&intent)throw new Error("Interrupted native decryption. Recover the interrupted test event explicitly; it was not acknowledged.")
      if (!receipt) {
        // Persist intent before native work. Never replay an ambiguous
        // transition or invent a receipt after an interrupted attempt.
        await journalWrite(intentKey,{fingerprint:event.fingerprint,expiresAt:event.expiresAt,state:"processing"})
        const evidenceUpdates:(readonly [string,unknown])[]=[]
        const intake = await beginIntake()
        machine = intake.machine
        const processed = await machine.receiveSyncChangesMsc4186(JSON.stringify([{type:"m.room.encrypted", sender:user, content:olmEventContent(event.envelope)}]), new sdk.DeviceLists(), new Map())
        if (processed.length !== 1 || !(processed[0] instanceof sdk.DecryptedToDeviceEvent) || processed[0].encryptionInfo.senderCurve25519Key !== peer.curve25519) throw new Error("Diagnostic could not be decrypted; no acknowledgement sent.")
        const decrypted = JSON.parse(processed[0].rawEvent)
        if (decrypted.sender !== user) throw new Error("Unexpected decrypted sender; no acknowledgement sent.")
        // Sibling diagnostics are not yet a conversation-scoped room-key
        // import path. Never acknowledge arbitrary sibling event types.
        if(sibling&&!conversationAccountId&&decrypted.type!==DEVICE_PROBE_TYPE)throw new Error("Unsupported sibling event; no acknowledgement sent.")
        if(conversationAccountId&&decrypted.type!=="m.room_key"&&decrypted.type!==SESSION_CHALLENGE_TYPE&&decrypted.type!==SESSION_RECEIPT_TYPE)throw new Error("Unsupported scoped sibling event; no acknowledgement sent.")
        if(active&&decrypted.type!=="m.room_key")throw Error("Only native room keys are accepted in the active direct key inbox.")
        if(prepared&&decrypted.type!=="m.room_key"&&decrypted.type!==SESSION_CHALLENGE_TYPE&&decrypted.type!==SESSION_RECEIPT_TYPE)throw new Error("Unsupported direct preparation event.")
        let response:PendingProbe|undefined
        if (decrypted.type === DEVICE_PROBE_TYPE) {
          const content = deviceProbeContent.safeParse(decrypted.content)
          if (!content.success || content.data.eventId !== event.eventId) throw new Error("Unexpected diagnostic; no acknowledgement sent.")
        } else if (decrypted.type === "m.room_key") {
          // The native result is still isolated. Validate its room before publication.
          const direct = prepared ?? active
          if (direct) {
            const {sessionId} = validateDirectPreparationRoomKey(decrypted.content, expectedRoom)
            signal?.throwIfAborted()
            const binding = directSessionKey(scope, identity, roomPeer, target, peer, direct, sessionId)
            evidenceUpdates.push(directSessionEntry(binding, event.fingerprint))
          } else validateTestRoomKey(decrypted.content,expectedRoom)
        } else if(decrypted.type===SESSION_CHALLENGE_TYPE){
          const challenge=validateSessionChallenge(decrypted.content,expectedRoom,peer,identity.deviceId)
          // Expired but authentic challenges need no response and cannot
          // contribute readiness evidence. Do not block the inbox forever.
          if(challenge.expiresAt>Date.now()&&(!prepared||challenge.readinessEpoch===prepared.readinessEpoch)){
            if (prepared) {
              await requireDirectSession(directSessionKey(scope, identity, roomPeer, target, peer, prepared, challenge.sessionId))
            }
            const eventHash=await sha256Text(JSON.stringify(["chatplus-session-challenge-event-v1",target,peer.deviceId,challenge.challengeId]))
            const opened=await machine.decryptRoomEvent(JSON.stringify({type:"m.room.encrypted",sender:user,event_id:"$"+eventHash+":chatplus.invalid",origin_server_ts:event.proof.createdAt,content:challenge.ciphertext}),new sdk.RoomId(expectedRoom),new sdk.DecryptionSettings(sdk.TrustRequirement.Untrusted))
            if(opened.sender?.toString()!==user||opened.senderDevice?.toString()!==peer.deviceId||String(opened.senderCurve25519Key)!==peer.curve25519||
              String(opened.senderClaimedEd25519Key)!==peer.ed25519)throw new Error("Challenge sender identity mismatch.")
            const payload=JSON.parse(opened.event)
            const secret=sessionSecretSchema.parse(payload.content)
            if(payload.type!==SESSION_CHALLENGE_TYPE||!sameSession(secret,challenge))throw new Error("Unexpected decrypted session challenge.")
            const sender={deviceId:peer.deviceId,ed25519:peer.ed25519,curve25519:peer.curve25519}
            const recipient={deviceId:identity.deviceId,ed25519:identity.ed25519,curve25519:identity.curve25519}
            const metadata=sessionChallengeMetadata.parse({readinessEpoch:secret.readinessEpoch,challengeId:secret.challengeId,roomId:secret.roomId,sessionId:secret.sessionId,senderDeviceId:secret.senderDeviceId,recipientDeviceId:secret.recipientDeviceId,expiresAt:secret.expiresAt})
            const proof={...metadata,generation,sender,recipient,commitment:await sha256Text(sessionCommitmentInput(location.origin,target,accountId,secret)),recipientAuthVersion:version,signedAt:Date.now()}
            if(proof.signedAt<metadata.expiresAt){
              const signature=(await machine.sign(sessionConfirmationStatement(location.origin,target,accountId,proof))).getSignature(new sdk.UserId("@u_"+scope+":chatplus.invalid"),new sdk.DeviceKeyId("ed25519:"+identity.deviceId))
              if(!signature)throw new Error("Unable to sign session confirmation.")
              const confirmation=sessionConfirmationSchema.parse({...proof,signature:signature.toBase64()})
              const device = await machine.getDevice(new sdk.UserId(user),new sdk.DeviceId(peer.deviceId))
              if (!device) throw Error("Missing staged recipient.")
              let sealed: string
              try {
                if (device.ed25519Key?.toBase64() !== peer.ed25519 || device.curve25519Key?.toBase64() !== peer.curve25519) throw Error("Staged recipient changed.")
                sealed = await device.encryptToDeviceEvent(SESSION_RECEIPT_TYPE,signedSessionReceiptSchema.parse({...secret,confirmation}))
              } finally { device.free() }
              response={eventId:hex(crypto.getRandomValues(new Uint8Array(16))),createdAt:Date.now(),envelope:extractOlmEnvelope(JSON.parse(sealed),identity.curve25519,peer.curve25519)}
            }
          }
        } else if(decrypted.type===SESSION_RECEIPT_TYPE){
          const {confirmation,...value}=signedSessionReceiptSchema.parse(decrypted.content)
          if(value.roomId!==expectedRoom||value.senderDeviceId!==identity.deviceId||value.recipientDeviceId!==peer.deviceId)throw new Error("Unexpected session receipt identity.")
          const marker=await journalRead<TestSessionMarker>(JSON.stringify([prepared?"direct-preparation-session":"test-session",scope,identity.deviceId,conversationAccountId||target,expectedRoom]))
          const receiptKey=sessionReadinessKey(scope,identity.deviceId,conversationAccountId||target,targetId,expectedRoom,Boolean(conversationAccountId))
          const evidence=await journalRead<PendingSessionEvidence>(receiptKey)
          const expected=(conversationAccountId?marker?.ownRecipients:marker?.recipients)?.find(d=>d.deviceId===peer.deviceId)
          // Obsolete receipts may be acknowledged, but never become evidence
          // for a rotated session, different device or expired challenge.
          if(marker&&marker.expiresAt>Date.now()&&expected&&evidence&&sessionEvidenceCurrent(evidence,{roomId:expectedRoom,sessionId:marker.sessionId,senderDeviceId:identity.deviceId,recipient:expected})&&sameSession(evidence,value)){
            if(expected.ed25519!==peer.ed25519||expected.curve25519!==peer.curve25519||
              evidence.commitment!==await sha256Text(sessionCommitmentInput(location.origin,accountId,target,value)))throw new Error("Session receipt commitment mismatch.")
            const candidate={...evidence,confirmedAt:Date.now(),confirmation}
            const binding={roomId:expectedRoom,sessionId:marker.sessionId,senderDeviceId:identity.deviceId,sender:identity,recipient:expected,generation,...(prepared?{readinessEpoch:prepared.readinessEpoch}:{})}
            // Never promote a receipt from a different authenticated session,
            // even if a previously encrypted response was retried.
            if(confirmation.recipientAuthVersion===event.proof.authVersion&&await verifiedSessionConfirmation(accountId,target,candidate,binding))evidenceUpdates.push([receiptKey,candidate])
          }
        } else throw new Error("Unexpected decrypted device event; no acknowledgement sent.")
        receipt={fingerprint:event.fingerprint, expiresAt:event.expiresAt,...(response?{response}:{})}
        // The receipt and any readiness confirmation become durable together.
        await intake.commit([[key,receipt],[intentKey,undefined],...evidenceUpdates])
      }
      if(receipt.response){
        const response=receipt.response
        if(response.envelope.senderKey!==identity.curve25519||response.envelope.recipientKey!==peer.curve25519)throw new Error("Stored receipt device identity changed.")
        const queued=await eventRequest(machine,scope,accountId,version,identity,target,targetId,generation,"send",response,conversationAccountId,directPreparationId)
        if(queued.state==="discarded")throw new Error("Encrypted response discarded by recipient. Recover and rotate the test session.")
        if(queued.state!=="pending"&&queued.state!=="acknowledged")throw new Error("Invalid encrypted receipt queue response.")
      }
      const ack = await eventRequest(machine, scope, accountId, version, identity, target, targetId, generation, "ack", {eventId:event.eventId},conversationAccountId,directPreparationId,directActivationId)
      if (ack.state !== "acknowledged") throw new Error("Invalid device acknowledgement.")
      count++
    }
    if(recoverInterrupted)return "No interrupted test event found in the current inbox page. Retrieve test events normally."
    return count + (active?" active direct key event(s) processed and acknowledged.":prepared?" direct preparation key event(s) processed and acknowledged.":" encrypted test event(s) processed and acknowledged.") + (page.hasMore ? " More events remain; retrieve again." : "")
  },Boolean(signal),signal)
  if (result === null) throw new Error("Register this browser first.")
  return result
}


async function experimentalRoomContext(accountId: string, target: string, signal?:AbortSignal) {
  if (accountId === target) throw new Error("Test room requires a distinct peer.")
  const response=await fetch("/api/e2ee/experimental-messages?peerAccountId="+encodeURIComponent(target),{credentials:"same-origin",cache:"no-store",signal})
  if(!response.ok)throw new Error("Experimental room unavailable.")
  const context=experimentalRoomContextSchema.parse(await response.json())
  const bytes = new TextEncoder().encode(experimentalRoomInput(location.origin,accountId,target,context.generation))
  const expected="!chatplus-test-" + hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))) + ":chatplus.invalid"
  if(context.peerAccountId!==target||context.roomId!==expected)throw new Error("Unexpected experimental room identity.")
  return context
}
async function experimentalRoomId(accountId:string,target:string,signal?:AbortSignal){
  return (await experimentalRoomContext(accountId,target,signal)).roomId
}
async function directPreparationContext(machine:Machine,scope:string,identity:EnrollmentPublicIdentity,accountId:string,version:number,target:string,generation:string){
  if(!generation||accountId===target)throw new Error("Direct preparation requires a current generated friendship.")
  const consent=await readinessMaintenance(machine,scope,accountId,version,identity,target,generation,"readiness-context")
  if(consent.state!=="agreed"||!consent.directPreparationId||consent.plaintextBlocked||consent.generation!==generation)throw new Error("A current mutual consent agreement is required for direct room preparation.")
  const activationId=consent.directPreparationId
  const roomId="!chatplus-direct-"+await sha256Text(directRoomInput(location.origin,accountId,target,generation,activationId))+":chatplus.invalid"
  return {activationId,roomId,generation,readinessEpoch:consent.readinessEpoch}
}
async function activeDirectRoomContext(accountId:string,target:string,activationId:string,generation:string,signal?:AbortSignal):Promise<DirectRoomContext>{
  const response=await fetch("/api/e2ee/direct-messages?peerAccountId="+encodeURIComponent(target),{credentials:"same-origin",cache:"no-store",signal})
  if(!response.ok)throw Error("Direct encrypted transport unavailable.")
  const context=directRoomContextSchema.parse(await response.json())
  const expected="!chatplus-direct-"+await sha256Text(directRoomInput(location.origin,accountId,target,generation,activationId))+":chatplus.invalid"
  if(accountId===target||context.peerAccountId!==target||context.generation!==generation||context.activationId!==activationId||context.roomId!==expected||context.activatedAt>Date.now())throw Error("Direct room identity changed.")
  signal?.throwIfAborted()
  return context
}
type RoomKeyBatch = {
  version: 2
  stage: RoomKeyBatchStage
  createdAt: number
  roomId: string
  recipients: {deviceId:string; ed25519:string; curve25519:string}[]
  ownRecipients?:{deviceId:string;ed25519:string;curve25519:string}[]
  packets: {requestId:string; progress:RoomKeyPacketProgress; recipients: (PendingProbe & {deviceId:string;user?:string})[]}[]
}

function recipientSnapshot(devices: PeerDevice[]) {
  return devices.map(({deviceId,ed25519,curve25519}) => ({deviceId,ed25519,curve25519})).sort((a,b) => a.deviceId.localeCompare(b.deviceId))
}

// Test namespace only, never invoked by normal message send. Every explicit
// new exchange rotates the outbound test session. All SDK requests are checked
// before storing or transmitting any packet, including unexpected cached devices.
export async function shareExperimentalRoomKey(accountId: string, target: string, recoverInterrupted=false,directPreparation=false,directActivationId?:string,options?:{automatic?:boolean;signal?:AbortSignal}) {
  const signal=options?.signal
  if(options?.automatic&&(!directActivationId||directPreparation||recoverInterrupted))throw Error("Invalid automatic rotation scope.")
  const result = await withRegisteredBrowser(accountId, async (scope, identity, _devices, machine, version) => {
    signal?.throwIfAborted()
    await assertOlmClaimSettled(scope,identity.deviceId,target)
    await assertOlmClaimSettled(scope,identity.deviceId,accountId)
    const sdk = await import("@matrix-org/matrix-sdk-crypto-wasm")
    const directory = await queryPeer(machine, scope, identity, accountId, version, target)
    if (!directory.devices.length || directory.devices.some(device => device.comparison !== "matched")) throw new Error("Compare every returned peer device before test room-key exchange.")
    const snapshot = recipientSnapshot(directory.devices)
    const sdkDevices = (await machine.getUserDevices(new sdk.UserId(directory.user))).devices()
    if (sdkDevices.length !== snapshot.length) throw new Error("SDK device cache differs from the current compared directory.")
    for (const device of sdkDevices) {
      const expected = snapshot.find(item => item.deviceId === device.deviceId.toString())
      if (!expected || device.ed25519Key?.toBase64() !== expected.ed25519 || device.curve25519Key?.toBase64() !== expected.curve25519) throw new Error("SDK device cache contains an unexpected identity.")
      await device.setLocalTrust(sdk.LocalTrust.Verified)
      if (!device.isLocallyTrusted()) throw new Error("SDK did not accept compared device trust.")
    }
    const ownUser="@u_"+scope+":chatplus.invalid"
    const active=_devices.filter(d=>d.revokedAt===null)
    const ownPins=await readPins(scope,identity.deviceId)
    const ownDevices:PeerDevice[]=active.filter(d=>d.deviceId!==identity.deviceId).map(d=>({...d,comparison:comparisonStatus(d,ownPins.find(p=>p.deviceId===d.deviceId))}))
    if(ownDevices.some(d=>d.comparison!=="matched"))throw new Error("Compare all sibling devices before exchanging a test room key.")
    const ownSnapshot=recipientSnapshot(ownDevices)
    if(ownSnapshot.length){
      const ownDirectory=validateOwnDeviceDirectory(await signedDistribution(machine,scope,accountId,version,identity.deviceId,accountId,"","query"),ownUser,active)
      const query=machine.queryKeysForUsers([new sdk.UserId(ownUser)])
      if(!query.id)throw new Error("Missing native own-device query.")
      await machine.markRequestAsSent(query.id,query.type,JSON.stringify(ownDirectory))
      const cached=(await machine.getUserDevices(new sdk.UserId(ownUser))).devices().filter(d=>d.deviceId.toString()!==identity.deviceId)
      if(cached.length!==ownSnapshot.length)throw new Error("Native sibling roster differs from current registry.")
      for(const d of cached){
        const expected=ownSnapshot.find(e=>e.deviceId===d.deviceId.toString())
        if(!expected||d.ed25519Key?.toBase64()!==expected.ed25519||d.curve25519Key?.toBase64()!==expected.curve25519)throw new Error("Unexpected native sibling identity.")
        await d.setLocalTrust(sdk.LocalTrust.Verified)
        if(!d.isLocallyTrusted())throw new Error("Native sibling trust failed.")
      }
    }
    // The WASM bridge consumes UserId wrappers passed in an array.
    const recipients = () => [new sdk.UserId(directory.user), ...(ownSnapshot.length ? [new sdk.UserId(ownUser)] : [])]
    await pruneJournal()
    const generation=directory.context.generation
    const prepared=directPreparation?await directPreparationContext(machine,scope,identity,accountId,version,target,generation):null
    if(prepared&&directActivationId)throw Error("Conflicting room scopes.")
    const activeRoom=directActivationId?await activeDirectRoomContext(accountId,target,directActivationId,generation):null
    const roomId=activeRoom?.roomId||prepared?.roomId||directory.context.roomId
    const assertRoomCurrent=async()=>{
      const actual=activeRoom?(await activeDirectRoomContext(accountId,target,activeRoom.activationId,generation)).roomId:prepared?(await directPreparationContext(machine,scope,identity,accountId,version,target,generation)).roomId:await experimentalRoomId(accountId,target)
      if(actual!==roomId)throw new Error("Room identity changed during key exchange.")
    }
    const key = JSON.stringify([activeRoom?"active-direct-room-out":prepared?"direct-preparation-room-out":"test-room-out",scope,identity.deviceId,target,roomId])
    const markerKey=JSON.stringify([activeRoom||prepared?"direct-preparation-session":"test-session",scope,identity.deviceId,target,roomId])
    let batch = await journalRead<RoomKeyBatch>(key)
    const decision=roomKeyRecoveryDecision(batch,recoverInterrupted)
    if(options?.automatic){
      // Recheck under the same Web Lock that owns native mutations.
      // Another tab may have sent or rotated since foreground inspection.
      const pending=await directPending(JSON.stringify(["direct-message-out",scope,identity.deviceId,target,roomId]))
      if(pending)return "Pending ciphertext preserved; automatic rotation deferred."
      const marker=await journalRead<TestSessionMarker>(markerKey)
      if(decision==="new"&&!directRotationNeeded(marker,snapshot,ownSnapshot,Date.now()))return "Direct session is current."
    }
    if(decision==="no-recovery")throw new Error("No interrupted test room-key exchange exists.")
    if(decision==="blocked")throw new Error("Room-key exchange was interrupted. Recover the exchange explicitly to rotate a fresh test session.")
    if(decision==="restart"){
      if(!activeRoom)await readinessMaintenance(machine,scope,accountId,version,identity,target,generation,"invalidate")
      // Do not replay a potentially consumed native request. Clear only the
      // experimental batch and its readiness marker; preserve pending messages.
      await journalUpdate([[key,undefined],[markerKey,undefined]])
      batch=undefined
    }
    if (batch && (batch.roomId !== roomId || JSON.stringify(batch.recipients) !== JSON.stringify(snapshot)||JSON.stringify(batch.ownRecipients||[])!==JSON.stringify(ownSnapshot))) throw new Error("Pending test room-key recipient set changed. Recover the exchange to rotate for the current devices.")
    if (!batch) {
      if(activeRoom&&options?.automatic){
        // Claim only fresh missing sessions, using the established per-account
        // native journal. Existing ambiguous claims were rejected above.
        for(const entry of [{account:target,user:directory.user,devices:snapshot,expected:directory.devices,generation},...(ownSnapshot.length?[{account:accountId,user:ownUser,devices:ownSnapshot,expected:active,generation:""}]:[])]){
          signal?.throwIfAborted()
          const claimKey=olmClaimKey(scope,identity.deviceId,entry.account)
          await prepareNativeOlmClaim({
            generation:entry.generation,recover:false,
            read:()=>journalRead<OlmClaimIntent>(claimKey),write:intent=>journalWrite(claimKey,intent),
            missing:()=>machine.getMissingSessions([new sdk.UserId(entry.user)]),
            claim:async pending=>{
              const body=JSON.parse(pending.body)
              const requested=body.one_time_keys?.[entry.user]
              if(!requested||Object.keys(body.one_time_keys).length!==1||!Object.keys(requested).length||Object.entries(requested).some(([id,algorithm])=>algorithm!=="signed_curve25519"||!entry.devices.some(d=>d.deviceId===id)))throw Error("Unexpected automatic prekey recipient.")
              const claimed:Record<string,unknown>=Object.create(null)
              for(const id of Object.keys(requested)){
                signal?.throwIfAborted()
                claimed[id]=validatePrekeyClaim(await signedDistribution(machine,scope,accountId,version,identity.deviceId,entry.account,entry.generation,"claim",id),entry.user,id)
              }
              return JSON.stringify({one_time_keys:{[entry.user]:claimed},failures:{}})
            },
            beforeApply:async()=>{
              signal?.throwIfAborted()
              validateOwnDeviceDirectory(await signedDistribution(machine,scope,accountId,version,identity.deviceId,entry.account,entry.generation,"query"),entry.user,entry.expected)
              await assertRoomCurrent()
              await journalWrite(markerKey,undefined)
            },
            apply:(pending,response)=>machine.markRequestAsSent(pending.id!,pending.type,response)
          })
        }
      }
      if (await machine.getMissingSessions(recipients())) throw new Error("Prepare peer and sibling sessions before exchanging a test room key.")
      signal?.throwIfAborted()
      const room = new sdk.RoomId(roomId)
      if(!activeRoom&&decision!=="restart")await readinessMaintenance(machine,scope,accountId,version,identity,target,generation,"invalidate")
      await journalWrite(markerKey,undefined)
      // Persist a blocking intent before native invalidate/share. A crash
      // before the complete packet journal must not auto-repeat native work.
      await journalWrite(key,{version:2,stage:"finalizing",createdAt:Date.now(),roomId,recipients:snapshot,ownRecipients:ownSnapshot,packets:[]})
      await machine.invalidateGroupSession(room)
      const settings = new sdk.EncryptionSettings()
      settings.historyVisibility = sdk.HistoryVisibility.Joined
      settings.sharingStrategy = sdk.CollectStrategy.onlyTrustedDevices()
      settings.rotationPeriodMessages = BigInt(100)
      const requests = await machine.shareRoomKey(room,recipients(),settings)
      if (requests.some(request => request.type !== sdk.RequestType.ToDevice)) throw new Error("Unexpected SDK request type.")
      const packets = validateMultiAccountRoomKeyPackets(requests,identity.curve25519,[...snapshot.map(d=>({...d,user:directory.user})),...ownSnapshot.map(d=>({...d,user:ownUser}))])
      const createdAt = Date.now()
      batch = {version:2,stage:"sending",createdAt,roomId,recipients:snapshot,ownRecipients:ownSnapshot,packets:packets.map(packet=>({requestId:packet.requestId,progress:"queued",
        recipients:packet.recipients.map(recipient=>({...recipient,createdAt,eventId:hex(crypto.getRandomValues(new Uint8Array(16)))}))}))}
      await journalWrite(key,batch)
    }
    for (const packet of batch.packets) {
      signal?.throwIfAborted()
      if(packet.progress==="marked")continue
      if(packet.progress!=="queued")throw new Error("Ambiguous native room-key delivery. Recover the exchange explicitly.")
      for (const recipient of packet.recipients) {
        signal?.throwIfAborted()
        const packetUser=recipient.user||directory.user
        const ownPacket=packetUser===ownUser
        if(!ownPacket&&packetUser!==directory.user)throw new Error("Unexpected stored room-key user.")
        const expected = (ownPacket?ownSnapshot:snapshot).find(item=>item.deviceId===recipient.deviceId)
        if (!expected || recipient.envelope.senderKey!==identity.curve25519 || recipient.envelope.recipientKey!==expected.curve25519) throw new Error("Stored room-key recipient identity changed.")
        const {eventId,createdAt,envelope}=recipient
        const reply=await eventRequest(machine,scope,accountId,version,identity,ownPacket?accountId:target,recipient.deviceId,generation,"send",{eventId,createdAt,envelope},ownPacket?target:undefined,prepared?.activationId,activeRoom?.activationId)
        if (reply.state!=="pending" && reply.state!=="acknowledged") throw new Error("Invalid room-key queue receipt.")
      }
      // The server accepted every intended packet. This is not recipient
      // decryption confirmation. Mark only this complete SDK request sent.
      // A crash after this intent, including after the native call, cannot
      // safely be distinguished from a crash before it. Never repeat the call.
      packet.progress="marking"
      await journalWrite(key,batch)
      await machine.markRequestAsSent(packet.requestId,sdk.RequestType.ToDevice,"{}")
      packet.progress="marked"
      await journalWrite(key,batch)
    }
    signal?.throwIfAborted()
    await assertRoomCurrent()
    // A crash during marker creation also requires explicit session rotation.
    batch.stage="finalizing"
    await journalWrite(key,batch)
    // Consume one local, never-transmitted event to capture the exact session
    // identity. The sender must refuse implicit SDK rotation or roster changes.
    const marker = megolmCiphertextSchema.parse(JSON.parse(await machine.encryptRoomEvent(new sdk.RoomId(roomId),"m.room.message",JSON.stringify({msgtype:"m.text",body:"local session marker"}))))
    if(marker.device_id!==identity.deviceId||marker.sender_key!==identity.curve25519)throw new Error("Unexpected native room-key marker identity.")
    await assertRoomCurrent()
    // Publish the marker and retire the batch in one local transaction.
    await journalUpdate([[markerKey,{sessionId:marker.session_id,recipients:snapshot,ownRecipients:ownSnapshot,expiresAt:Date.now()+3600000,sentCount:0}],[key,undefined]])
    if(activeRoom)return "Rotated direct pilot room key queued for "+(snapshot.length+ownSnapshot.length)+" compared devices. Recipient import is not confirmed."
    return (prepared?"Separate direct preparation room key queued for ":"Rotated experimental room key queued for ") + (snapshot.length+ownSnapshot.length) + " compared device(s). Recipient import is not confirmed; chat encryption remains inactive."
  },Boolean(signal),signal)
  if (result === null) throw new Error("Register this browser first.")
  return result
}


type PendingTestMessage=Pick<ExperimentalSend,"eventId"|"createdAt"|"recipients"|"ownRecipients"|"content">
async function loadDirectOutbox(key:string){return readDirectOutbox(await journalRead<unknown>(key))}
async function directPending(key:string){return (await loadDirectOutbox(key))?.entries[0]?.message}
function addDirectPending(current:DirectOutbox|undefined,pending:PendingTestMessage){
  if(!pending.ownRecipients)throw Error("Direct ciphertext requires explicit sibling audience.")
  return appendDirectOutbox(current,{...pending,ownRecipients:pending.ownRecipients},Date.now())
}
type TestSessionMarker={sessionId:string;recipients:ReturnType<typeof recipientSnapshot>;ownRecipients?:ReturnType<typeof recipientSnapshot>;expiresAt:number;sentCount?:number}
// Never persist offline authorization. A fresh online verification is
// required after reload, session change, or two minutes without contact.
type OfflineDirectGrant={accountId:string;target:string;sessionIdentity:string;context:DirectRoomContext;identity:EnrollmentPublicIdentity;peer:ReturnType<typeof recipientSnapshot>;siblings:ReturnType<typeof recipientSnapshot>;sessionId:string;expiresAt:number}
let offlineDirectGrant:OfflineDirectGrant|undefined
export function clearOfflineDirectGrant(accountId:string,target:string,activationId:string){
  if(offlineDirectGrant?.accountId===accountId&&offlineDirectGrant.target===target&&offlineDirectGrant.context.activationId===activationId)offlineDirectGrant=undefined
}
export async function queueOfflineDirectMessage(accountId:string,target:string,activationId:string,sessionIdentity:string,text:string,eventId:string,signal?:AbortSignal){
  const grant=offlineDirectGrant
  if(navigator.onLine||!grant||grant.accountId!==accountId||grant.target!==target||grant.sessionIdentity!==sessionIdentity||grant.context.activationId!==activationId||grant.expiresAt<=Date.now())throw Error("A recent online-verified direct session is required to queue offline.")
  const scope=await accountScope(accountId)
  return withBrowserLock(scope,true,signal,async ()=>{
    signal?.throwIfAborted()
    if(offlineDirectGrant!==grant||grant.expiresAt<=Date.now()||navigator.onLine)throw Error("Offline session changed.")
    const record=await localRecord(scope,false)
    if(!record||record.deviceId!==grant.identity.deviceId)throw Error("Local device changed.")
    await assertOlmClaimSettled(scope,record.deviceId,target)
    await assertOlmClaimSettled(scope,record.deviceId,accountId)
    const roomId=grant.context.roomId
    const key=JSON.stringify(["direct-message-out",scope,record.deviceId,target,roomId])
    const markerKey=JSON.stringify(["direct-preparation-session",scope,record.deviceId,target,roomId])
    const marker=await journalRead<TestSessionMarker>(markerKey)
    const outbox=await loadDirectOutbox(key)
    await assertDirectEventNotHeld(scope,record.deviceId,target,roomId,eventId)
    if(outbox?.entries.some(entry=>entry.message.eventId===eventId))throw Error("This event is already queued.")
    if(await journalRead<RoomKeyBatch>(JSON.stringify(["active-direct-room-out",scope,record.deviceId,target,roomId])))throw Error("Pending key exchange must be reconciled first.")
    if(!canAppendDirectOutbox(outbox,Date.now(),grant.peer,grant.siblings,record.deviceId,grant.identity.curve25519,grant.sessionId))throw Error("Offline outbox is full, expired or bound to another device session.")
    if(!marker||marker.sessionId!==grant.sessionId||directRotationNeeded(marker,grant.peer,grant.siblings,Date.now()))throw Error("Direct session needs online rotation.")
    const peerPins=await readPins(scope,record.deviceId,await accountScope(target)),ownPins=await readPins(scope,record.deviceId)
    if(grant.peer.some(d=>comparisonStatus({...d,name:d.deviceId,revokedAt:null},peerPins.find(p=>p.deviceId===d.deviceId))!=="matched")||grant.siblings.some(d=>comparisonStatus({...d,name:d.deviceId,revokedAt:null},ownPins.find(p=>p.deviceId===d.deviceId))!=="matched"))throw Error("Local device comparison changed.")
    const sdk=await import("@matrix-org/matrix-sdk-crypto-wasm")
    await sdk.initAsync()
    const machine=await sdk.OlmMachine.initialize(new sdk.UserId("@u_"+scope+":chatplus.invalid"),new sdk.DeviceId(record.deviceId),activeStoreName(record),record.storeSecret)
    try{
      machine.roomKeyRequestsEnabled=false
      machine.roomKeyForwardingEnabled=false
      if(machine.identityKeys.ed25519.toBase64()!==grant.identity.ed25519||machine.identityKeys.curve25519.toBase64()!==grant.identity.curve25519)throw Error("Local identity changed.")
      signal?.throwIfAborted()
      if(offlineDirectGrant!==grant||grant.expiresAt<=Date.now()||navigator.onLine)throw Error("Offline session changed.")
      const body=testMessageContent.parse({msgtype:"m.text",body:text.trim(),chatplus_event_id:eventId})
      const content=megolmCiphertextSchema.parse(JSON.parse(await machine.encryptRoomEvent(new sdk.RoomId(roomId),"m.room.message",JSON.stringify(body))))
      if(content.session_id!==marker.sessionId||content.device_id!==record.deviceId||content.sender_key!==grant.identity.curve25519){
        await journalWrite(markerKey,undefined)
        throw Error("Native session changed. Reconnect before sending.")
      }
      // No plaintext is written to the journal; no network request is made.
      // Once encrypted, keep the exact event even if the view was aborted.
      const pending:PendingTestMessage={eventId,createdAt:Date.now(),recipients:grant.peer,ownRecipients:grant.siblings,content}
      const updated=addDirectPending(outbox,pending)
      await journalUpdate([[key,updated],[markerKey,{...marker,sentCount:(marker.sentCount??0)+1}]])
      return {message:"Encrypted message saved on this device. Reconnect and choose Retry encrypted message to send it.",count:updated.entries.length,headId:updated.entries[0].message.eventId}
    }finally{machine.close()}
  })
}
function pendingDirectFingerprint(accountId:string,target:string,identity:EnrollmentPublicIdentity,direct:DirectRoomContext,pending:PendingTestMessage){
  if(!pending.ownRecipients||pending.createdAt<direct.activatedAt||pending.content.device_id!==identity.deviceId||pending.content.sender_key!==identity.curve25519)throw Error("Pending ciphertext identity mismatch.")
  return sha256Text(directMessageIdentity(location.origin,accountId,{...pending,ownRecipients:pending.ownRecipients,action:"send",deviceId:identity.deviceId,peerAccountId:target,roomId:direct.roomId,activationId:direct.activationId} as DirectSend))
}

async function checkPendingReceipt(machine:Machine,scope:string,accountId:string,version:number,identity:EnrollmentPublicIdentity,direct:DirectRoomContext,eventId:string,fingerprint:string,signal?:AbortSignal){
  const reply=directReceiptSchema.parse(await directCiphertextRequest(machine,scope,accountId,version,identity,direct,"receipt",{eventId,fingerprint},signal))
  if(reply.eventId!==eventId)throw Error("Unexpected delivery reconciliation.")
  if(reply.state==="accepted"&&reply.fingerprint!==fingerprint)throw Error("Delivery fingerprint mismatch.")
  return reply
}

async function assertDirectEventNotHeld(scope:string,deviceId:string,target:string,roomId:string,eventId:string){
  const key=JSON.stringify(["direct-message-held",scope,deviceId,target,roomId,eventId])
  if(await journalRead(key)!==undefined)throw Error("Message already set aside.")
}
function heldIndexKey(scope:string,deviceId:string,target:string,roomId:string){
  return JSON.stringify(["direct-held-index",scope,deviceId,target,roomId])
}
async function heldReferences(key:string){
  const raw=await journalRead(key)
  return raw===undefined?[]:heldDirectIndex.parse(raw).items.filter(item=>item.expiresAt>Date.now())
}
function heldIndex(items:Awaited<ReturnType<typeof heldReferences>>){
  return items.length?heldDirectIndex.parse({items,expiresAt:Math.max(...items.map(item=>item.expiresAt))}):undefined
}

// A later exact receipt can settle a set-aside message. Never put it back
// into the sending queue, including on timeout or an unknown receipt.
export async function checkSetAsideReceipt(accountId:string,target:string,activationId:string,sessionIdentity:string,expected:BlockedDirectHead,signal:AbortSignal){
  const result=await withRegisteredBrowser(accountId,async(scope,identity,_devices,machine,version,authenticatedAt)=>{
    if(!sessionIdentity||sasSessionIdentity(accountId,version,authenticatedAt)!==sessionIdentity)throw Error("Session changed.")
    const context=await experimentalRoomContext(accountId,target,signal)
    const direct=await activeDirectRoomContext(accountId,target,activationId,context.generation,signal)
    const index=heldIndexKey(scope,identity.deviceId,target,direct.roomId)
    const items=await heldReferences(index)
    const item=items.find(row=>row.eventId===expected.eventId)
    if(!item||item.createdAt!==expected.createdAt||item.fingerprint!==expected.fingerprint)throw Error("Selected message changed.")
    const key=JSON.stringify(["direct-message-held",scope,identity.deviceId,target,direct.roomId,item.eventId])
    const held=await journalRead<{entry:DirectOutbox["entries"][number];fingerprint:string}>(key)
    const pending=readDirectOutbox(held?.entry?.message)?.entries[0].message
    if(!held||!pending||pending.eventId!==item.eventId||held.fingerprint!==item.fingerprint||
       await pendingDirectFingerprint(accountId,target,identity,direct,pending)!==item.fingerprint)throw Error("Saved message changed.")
    const reply=await checkPendingReceipt(machine,scope,accountId,version,identity,direct,item.eventId,item.fingerprint,signal)
    if(reply.state==="accepted"){
      signal.throwIfAborted()
      await journalUpdate([[index,heldIndex(items.filter(row=>row.eventId!==item.eventId))],[key,undefined]])
    }
    return reply.state
  },true,signal)
  if(!result)throw Error("Current browser registration required.")
  return result
}

// Only the explicit sender action can set aside one blocked ciphertext.
// Hold the account Web Lock across validation, receipt lookup and the single
// local transaction. Never infer non-delivery from an unknown receipt.
export async function setAsideBlockedDirectMessage(accountId:string,target:string,activationId:string,sessionIdentity:string,expected:BlockedDirectHead,signal:AbortSignal){
  clearOfflineDirectGrant(accountId,target,activationId)
  const result=await withRegisteredBrowser(accountId,async(scope,identity,devices,machine,version,authenticatedAt)=>{
    if(!sessionIdentity||sasSessionIdentity(accountId,version,authenticatedAt)!==sessionIdentity)throw Error("Session changed.")
    await assertOlmClaimSettled(scope,identity.deviceId,target)
    await assertOlmClaimSettled(scope,identity.deviceId,accountId)
    const directory=await queryPeer(machine,scope,identity,accountId,version,target,signal)
    if(!directory.devices.length||directory.devices.some(device=>device.comparison!=="matched"))throw Error("Compare all peer devices first.")
    const peer=recipientSnapshot(directory.devices)
    const siblings=await comparedSiblingSnapshot(scope,identity,devices)
    const direct=await activeDirectRoomContext(accountId,target,activationId,directory.context.generation,signal)
    const key=JSON.stringify(["direct-message-out",scope,identity.deviceId,target,direct.roomId])
    const outbox=await loadDirectOutbox(key)
    if(!outbox)throw Error("Outbox has changed.")
    const entry=outbox.entries[0],pending=entry.message
    const fingerprint=await pendingDirectFingerprint(accountId,target,identity,direct,pending)
    if(pending.eventId!==expected.eventId||pending.createdAt!==expected.createdAt||fingerprint!==expected.fingerprint)throw Error("Queued ciphertext changed.")
    const state=experimentalComposerState({identity,peer,siblings,pending,now:Date.now(),retentionMs:EXPERIMENTAL_MESSAGE_RETENTION_MS})
    if(state.kind!=="blocked"||state.eventId!==pending.eventId)throw Error("Message is eligible for exact retry.")
    const reply=await checkPendingReceipt(machine,scope,accountId,version,identity,direct,pending.eventId,fingerprint,signal)
    const remaining=removeDirectHead(outbox,pending.eventId)
    if(reply.state==="accepted"){
      signal.throwIfAborted()
      await journalWrite(key,remaining)
      return "accepted" as const
    }
    // Separate journal namespace, never read as an outbox. Normal expiry
    // maintenance can prune the local copy after the direct retention period.
    const heldKey=JSON.stringify(["direct-message-held",scope,identity.deviceId,target,direct.roomId,pending.eventId])
    if(await journalRead(heldKey)!==undefined)throw Error("Local event already recorded.")
    const index=heldIndexKey(scope,identity.deviceId,target,direct.roomId)
    const items=await heldReferences(index)
    const heldAt=Date.now(),expiresAt=heldAt+DIRECT_MESSAGE_RETENTION_MS
    const updated=heldIndex([...items,{eventId:pending.eventId,createdAt:pending.createdAt,fingerprint,expiresAt}])
    signal.throwIfAborted()
    await journalUpdate([[heldKey,{version:1,entry,fingerprint,heldAt,expiresAt}],[index,updated],[key,remaining]])
    return "held" as const
  },true,signal)
  if(!result)throw Error("Current browser registration required.")
  return result
}

export async function reconcileDirectPending(accountId:string,target:string,activationId:string,signal?:AbortSignal){
  const result=await withRegisteredBrowser(accountId,async(scope,identity,_devices,machine,version)=>{
    const context=await experimentalRoomContext(accountId,target,signal)
    const direct=await activeDirectRoomContext(accountId,target,activationId,context.generation,signal)
    const key=JSON.stringify(["direct-message-out",scope,identity.deviceId,target,direct.roomId])
    const outbox=await loadDirectOutbox(key)
    if(!outbox)return {state:"none"} as const
    const pending=outbox.entries[0].message
    const reserved=reserveDirectAttempt(outbox,Date.now())
    if(!reserved)return {state:"deferred",eventId:pending.eventId,count:outbox.entries.length,nextAttemptAt:outbox.entries[0].nextAttemptAt} as const
    await journalWrite(key,reserved)
    const fingerprint=await pendingDirectFingerprint(accountId,target,identity,direct,pending)
    const reply=await checkPendingReceipt(machine,scope,accountId,version,identity,direct,pending.eventId,fingerprint,signal)
    if(reply.state==="accepted"){
      const remaining=removeDirectHead(reserved,pending.eventId)
      await journalWrite(key,remaining)
      return {state:"accepted",eventId:pending.eventId,count:remaining?.entries.length??0} as const
    }
    // Unknown is not proof of non-delivery. Preserve the same pending
    // ciphertext. Only an explicit retry can send that event again.
    return {state:"unknown",eventId:pending.eventId,count:reserved.entries.length} as const
  },!signal,signal)
  return result??{state:"none"} as const
}
export type TestMessageView={priorConfirmation?:'issue'|'obtain';importedAt?:number;id:string;sequence:number;createdAt:number;expiresAt:number;outgoing:boolean;body:string|null;status:"decrypted"|"unavailable";reference?:DirectReference;action?:DirectAction}

async function experimentalMessageRequest(machine:Machine,scope:string,actor:string,version:number,identity:EnrollmentPublicIdentity,target:string,roomId:string,action:"send"|"history",fields:Partial<PendingTestMessage>&{after?:number},signal?:AbortSignal){
  signal?.throwIfAborted()
  if(!Number.isSafeInteger(version)||version<0) throw new Error("Invalid device session.")
  const sdk=await import("@matrix-org/matrix-sdk-crypto-wasm")
  const proof:ExperimentalMessageProof={action,deviceId:identity.deviceId,peerAccountId:target,roomId,timestamp:Date.now(),nonce:hex(crypto.getRandomValues(new Uint8Array(32))),...fields}
  const signature=(await machine.sign(experimentalMessageStatement(location.origin,actor,version,proof))).getSignature(new sdk.UserId("@u_"+scope+":chatplus.invalid"),new sdk.DeviceKeyId("ed25519:"+identity.deviceId))
  if(!signature) throw new Error("Unable to sign experimental message request.")
  const signed=experimentalMessageRequestSchema.parse({...proof,signature:signature.toBase64()})
  const response=await fetch("/api/e2ee/experimental-messages",{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"Content-Type":"application/json"},body:JSON.stringify(signed),signal})
  const reply=await response.json()
  signal?.throwIfAborted()
  if(!response.ok) throw new Error(reply.message||"Experimental ciphertext request failed.")
  return reply
}

async function directCiphertextRequest(machine:Machine,scope:string,actor:string,version:number,identity:EnrollmentPublicIdentity,context:DirectRoomContext,action:"send"|"history"|"receipt",fields:Partial<PendingTestMessage>&{after?:number;fingerprint?:string},signal?:AbortSignal){
  signal?.throwIfAborted()
  if(!Number.isSafeInteger(version)||version<0)throw Error("Invalid device session.")
  const sdk=await import("@matrix-org/matrix-sdk-crypto-wasm")
  const proof:DirectMessageProof={action,deviceId:identity.deviceId,peerAccountId:context.peerAccountId,roomId:context.roomId,activationId:context.activationId,timestamp:Date.now(),nonce:hex(crypto.getRandomValues(new Uint8Array(32))),...fields}
  const signature=(await machine.sign(directMessageStatement(location.origin,actor,version,proof))).getSignature(new sdk.UserId("@u_"+scope+":chatplus.invalid"),new sdk.DeviceKeyId("ed25519:"+identity.deviceId))
  if(!signature)throw Error("Unable to sign direct ciphertext.")
  const signed=directMessageRequestSchema.parse({...proof,signature:signature.toBase64()})
  const response=await fetch("/api/e2ee/direct-messages",{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"Content-Type":"application/json"},body:JSON.stringify(signed),signal})
  if(!response.ok)throw Error("Direct encrypted transport request failed.")
  const result=await response.json()
  signal?.throwIfAborted()
  return result
}

// A new send requires a completed room-key fanout marker. A retry must
// explicitly reuse the exact journalled ciphertext and event ID, not new text.
// One foreground operation per maintenance tick. Never automatically
// discard, reset an ambiguous ratchet, or retry user messages.
export async function maintainDirectSession(accountId:string,target:string,activationId:string,round:number,signal?:AbortSignal){
  const plan=await withRegisteredBrowser(accountId,async(scope,identity,devices,machine,version)=>{
    const directory=await queryPeer(machine,scope,identity,accountId,version,target,signal)
    const direct=await activeDirectRoomContext(accountId,target,activationId,directory.context.generation,signal)
    const peers=directory.devices.filter(d=>d.comparison==="matched")
    const pins=await readPins(scope,identity.deviceId)
    const siblings=devices.filter(d=>d.revokedAt===null&&d.deviceId!==identity.deviceId)
    const compared:PeerDevice[]=siblings.map(d=>({...d,comparison:comparisonStatus(d,pins.find(p=>p.deviceId===d.deviceId))})).filter(d=>d.comparison==="matched")
    const pending=await directPending(JSON.stringify(["direct-message-out",scope,identity.deviceId,target,direct.roomId]))
    const marker=await journalRead<TestSessionMarker>(JSON.stringify(["direct-preparation-session",scope,identity.deviceId,target,direct.roomId]))
    const batch=await journalRead<RoomKeyBatch>(JSON.stringify(["active-direct-room-out",scope,identity.deviceId,target,direct.roomId]))
    const claimInterrupted=Boolean(await journalRead<OlmClaimIntent>(olmClaimKey(scope,identity.deviceId,target))||await journalRead<OlmClaimIntent>(olmClaimKey(scope,identity.deviceId,accountId)))
    const decision=directMaintenanceDecision({trusted:peers.length>0&&peers.length===directory.devices.length&&compared.length===siblings.length,pending:pending!==undefined,claimInterrupted,batchDecision:roomKeyRecoveryDecision(batch,false),rotationNeeded:directRotationNeeded(marker,recipientSnapshot(peers),recipientSnapshot(compared),Date.now())})
    const recipients=[...peers.map(d=>({account:target,deviceId:d.deviceId,conversation:undefined})),...compared.map(d=>({account:accountId,deviceId:d.deviceId,conversation:target}))]
    return {decision,recipient:recipients.length?recipients[Math.abs(round)%recipients.length]:undefined}
  },true,signal)
  signal?.throwIfAborted()
  if(!plan||plan.decision==="manual")return "manual" as const
  if(plan.decision==="rotate"){
    await shareExperimentalRoomKey(accountId,target,false,false,activationId,{automatic:true,signal})
    return "rotated" as const
  }
  if(plan.recipient)await receiveDeviceProbes(accountId,plan.recipient.account,plan.recipient.deviceId,false,plan.recipient.conversation,false,activationId,signal)
  return "retrieved" as const
}

export async function inspectExperimentalComposer(accountId:string,target:string,signal?:AbortSignal,directActivationId?:string):Promise<ExperimentalComposerState>{
  if(directActivationId)clearOfflineDirectGrant(accountId,target,directActivationId)
  const result=await withRegisteredBrowser(accountId,async(scope,identity,devices,machine,version,authenticatedAt)=>{
    await assertOlmClaimSettled(scope,identity.deviceId,target)
    await assertOlmClaimSettled(scope,identity.deviceId,accountId)
    const directory=await queryPeer(machine,scope,identity,accountId,version,target,signal)
    if(!directory.devices.length||directory.devices.some(d=>d.comparison!=="matched"))return {kind:"blocked",reason:"Compare every active peer device in Security settings."} as const
    const peer=recipientSnapshot(directory.devices)
    const siblings=await comparedSiblingSnapshot(scope,identity,devices)
    const direct=directActivationId?await activeDirectRoomContext(accountId,target,directActivationId,directory.context.generation,signal):null
    const roomId=direct?.roomId||directory.context.roomId
    const key=JSON.stringify([direct?"direct-message-out":"test-message-out",scope,identity.deviceId,target,roomId])
    const outbox=direct?await loadDirectOutbox(key):undefined
    const pending=direct?outbox?.entries[0]?.message:await journalRead<PendingTestMessage>(key)
    const marker=await journalRead<TestSessionMarker>(JSON.stringify([direct?"direct-preparation-session":"test-session",scope,identity.deviceId,target,roomId]))
    signal?.throwIfAborted()
    if(direct){
      if(pending&&(!pending.ownRecipients||pending.createdAt<direct.activatedAt))return {kind:"blocked",reason:"Pending ciphertext is not valid for this cutover."} as const
      await activeDirectRoomContext(accountId,target,direct.activationId,direct.generation,signal)
    }else if(await experimentalRoomId(accountId,target,signal)!==roomId)throw new Error("Conversation changed.")
    const held=direct?await heldReferences(heldIndexKey(scope,identity.deviceId,target,roomId)):[]
    const extra=held.length?{held}:{}
    if(direct&&!pending&&directRotationNeeded(marker,peer,siblings,Date.now()))return {...extra,kind:"blocked",reason:"Direct session needs rotation. Foreground maintenance will attempt a safe exchange; check Security settings if it remains blocked."} as const
    const readiness=experimentalComposerState({identity,peer,siblings,pending,marker,now:Date.now(),retentionMs:EXPERIMENTAL_MESSAGE_RETENTION_MS})
    if(direct&&pending&&outbox&&readiness.kind==="blocked"&&readiness.eventId===pending.eventId){
      const fingerprint=await pendingDirectFingerprint(accountId,target,identity,direct,pending)
      return {...readiness,...extra,queueCount:outbox.entries.length,blockedHead:{eventId:pending.eventId,createdAt:pending.createdAt,fingerprint}}
    }
    const sessionIdentity=sasSessionIdentity(accountId,version,authenticatedAt)
    if(direct&&marker&&readiness.kind==="ready"&&sessionIdentity)offlineDirectGrant={accountId,target,context:direct,identity,peer,siblings,sessionIdentity,sessionId:marker.sessionId,expiresAt:Math.min(Date.now()+120000,marker.expiresAt-120000)}
    return {...readiness,...extra,...(direct&&outbox?{queueCount:outbox.entries.length}:{})}
  },Boolean(signal&&!directActivationId),signal)
  signal?.throwIfAborted()
  return result??{kind:"blocked",reason:"Register this browser in Security settings."}
}
export async function sendExperimentalMessage(accountId:string,target:string,text?:string,options?:{signal?:AbortSignal;eventId?:string;directActivationId?:string;expectedPendingId?:string;directAction?:DirectAction}){
  const signal=options?.signal
  if(options?.directAction&&(!options.directActivationId||text===undefined))throw Error("Message actions require a new direct ciphertext event.")
  signal?.throwIfAborted()
  const result=await withRegisteredBrowser(accountId,async(scope,identity,_devices,machine,version)=>{
    await assertOlmClaimSettled(scope,identity.deviceId,target)
    await assertOlmClaimSettled(scope,identity.deviceId,accountId)
    const sdk=await import("@matrix-org/matrix-sdk-crypto-wasm")
    const directory=await queryPeer(machine,scope,identity,accountId,version,target,signal)
    if(!directory.devices.length||directory.devices.some(d=>d.comparison!=="matched")) throw new Error("Compare every peer device first.")
    const snapshot=recipientSnapshot(directory.devices)
    const pins=await readPins(scope,identity.deviceId)
    const siblings:PeerDevice[]=_devices.filter(d=>d.revokedAt===null&&d.deviceId!==identity.deviceId).map(d=>({...d,comparison:comparisonStatus(d,pins.find(p=>p.deviceId===d.deviceId))}))
    if(siblings.some(d=>d.comparison!=="matched"))throw new Error("Compare every active sibling device first.")
    const ownSnapshot=recipientSnapshot(siblings)
    const direct=options?.directActivationId?await activeDirectRoomContext(accountId,target,options.directActivationId,directory.context.generation,signal):null
    const roomId=direct?.roomId||directory.context.roomId
    const key=JSON.stringify([direct?"direct-message-out":"test-message-out",scope,identity.deviceId,target,roomId])
    const markerKey=JSON.stringify([direct?"direct-preparation-session":"test-session",scope,identity.deviceId,target,roomId])
    let outbox=direct?await loadDirectOutbox(key):undefined
    let pending:PendingTestMessage|undefined=direct?outbox?.entries[0]?.message:await journalRead<PendingTestMessage>(key)
    if(direct&&text===undefined&&!options?.expectedPendingId)throw Error("Select a queued encrypted message before retrying.")
    if(options?.expectedPendingId&&(!pending||pending.eventId!==options.expectedPendingId||text!==undefined))throw Error("Pending ciphertext changed; refresh before retry.")
    if(pending&&text!==undefined) throw new Error("An encrypted message is pending. Use retry before composing another.")
    if(!pending&&text===undefined) return "No pending encrypted message."
    const marker=await journalRead<TestSessionMarker>(markerKey)
    if(direct&&pending&&(!pending.ownRecipients||pending.createdAt<direct.activatedAt))throw Error("Pending ciphertext is not valid for this cutover.")
    const readiness=experimentalComposerState({identity,peer:snapshot,siblings:ownSnapshot,pending,marker,now:Date.now(),retentionMs:EXPERIMENTAL_MESSAGE_RETENTION_MS})
    if(readiness.kind==="blocked")throw new Error(readiness.reason)
    signal?.throwIfAborted()
    if(!pending){
      if(direct&&directRotationNeeded(marker,snapshot,ownSnapshot,Date.now()))throw Error("Direct room requires a fresh session before sending.")
      if(!marker||readiness.kind!=="ready")throw new Error("Rotate and exchange a test room key for all current devices first.")
      const eventId=options?.eventId??hex(crypto.getRandomValues(new Uint8Array(16)))
      if(direct)await assertDirectEventNotHeld(scope,identity.deviceId,target,roomId,eventId)
      const body=direct?makeDirectPlaintext(accountId,direct.activationId,eventId,text??"",options?.directAction):testMessageContent.parse({msgtype:"m.text",body:text?.trim(),chatplus_event_id:eventId})
      const content=megolmCiphertextSchema.parse(JSON.parse(await machine.encryptRoomEvent(new sdk.RoomId(roomId),"m.room.message",JSON.stringify(body))))
      if(content.session_id!==marker.sessionId||content.device_id!==identity.deviceId||content.sender_key!==identity.curve25519){
        await journalUpdate([[markerKey,undefined]])
        if(!direct)await readinessMaintenance(machine,scope,accountId,version,identity,target,directory.context.generation,"invalidate")
        throw new Error(direct?"Direct session changed. Pilot sending is paused pending supported key recovery.":"SDK session changed. Rotate the test room key before sending.")
      }
      pending={eventId,createdAt:Date.now(),recipients:snapshot,ownRecipients:ownSnapshot,content}
      // Commit ciphertext and the rotation counter together; never
      // advance the visible send state without durable ciphertext.
      if(direct){
        outbox=addDirectPending(outbox,pending)
        await journalUpdate([[key,outbox],[markerKey,{...marker,sentCount:(marker.sentCount??0)+1}]])
      }else await journalWrite(key,pending)
    }
    if(pending.createdAt+EXPERIMENTAL_MESSAGE_RETENTION_MS<=Date.now()) throw new Error("Pending encrypted message expired.")
    if(JSON.stringify(pending.recipients)!==JSON.stringify(snapshot)||JSON.stringify(pending.ownRecipients||[])!==JSON.stringify(ownSnapshot)||pending.content.device_id!==identity.deviceId||pending.content.sender_key!==identity.curve25519) throw new Error("Pending encrypted message has a different recipient roster; it cannot be sent.")
    // Once native encryption has advanced, persist its ciphertext even when
    // the UI aborts. Never re-encrypt a possibly committed send on retry.
    signal?.throwIfAborted()
    const reply=direct?await directCiphertextRequest(machine,scope,accountId,version,identity,direct,"send",pending,signal):await experimentalMessageRequest(machine,scope,accountId,version,identity,target,roomId,"send",pending,signal)
    if(reply.eventId!==pending.eventId||!Number.isSafeInteger(reply.sequence)||reply.sequence<1||typeof reply.duplicate!=="boolean") throw new Error("Invalid encrypted message receipt.")
    if(direct){
      if(!outbox)throw Error("Missing direct outbox.")
      await journalWrite(key,removeDirectHead(outbox,pending.eventId))
    }else await journalWrite(key,undefined)
    return direct?"Direct pilot ciphertext accepted. Recipient decryption is not confirmed.":"Encrypted test message accepted. Recipient decryption is not confirmed."
  },Boolean(signal&&!(options?.directActivationId&&options.expectedPendingId&&text===undefined)),signal)
  if(result===null) throw new Error("Register this browser first.")
  return result
}

async function verifyHistorySignature(event:ExperimentalHistoryEvent|DirectHistoryEvent,signingKey:string){
  const direct="activationId" in event
  const statement=direct?directMessageStatement(location.origin,event.senderAccountId,event.proof.authVersion,reconstructDirectSend(event)):experimentalMessageStatement(location.origin,event.senderAccountId,event.proof.authVersion,reconstructExperimentalSend(event))
  const key=await crypto.subtle.importKey("raw",decodeB64(signingKey),{name:"Ed25519"},false,["verify"])
  if(!await crypto.subtle.verify("Ed25519",key,decodeB64(event.proof.signature),new TextEncoder().encode(statement))) throw new Error("Encrypted message signature mismatch.")
  const hash=hex(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(direct?directMessageIdentity(location.origin,event.senderAccountId,reconstructDirectSend(event)):experimentalMessageIdentity(location.origin,event.senderAccountId,reconstructExperimentalSend(event))))))
  if(hash!==event.fingerprint) throw new Error("Encrypted message fingerprint mismatch.")
}

// Fetch a bounded history afresh. Decrypted text is returned only to the
// visible React state, never persisted, sent to telemetry or server search.
export async function readExperimentalMessages(accountId:string,target:string,signal?:AbortSignal):Promise<TestMessageView[]>{
  return (await readCiphertextHistory(accountId,target,signal)).messages
}
export async function readDirectMessagePage(accountId:string,target:string,activationId:string,after:number,signal?:AbortSignal){
  if(!activationId||!Number.isSafeInteger(after)||after<0)throw Error("Invalid direct history cursor.")
  return readCiphertextHistory(accountId,target,signal,activationId,after)
}
// At most four signed pages per foreground synchronization window. Reuse
// one native lock/directory query rather than one SDK initialization per page.
export async function readDirectMessageWindow(accountId:string,target:string,activationId:string,after:number,signal?:AbortSignal){
  if(!activationId||!Number.isSafeInteger(after)||after<0)throw Error("Invalid direct history cursor.")
  const result=await readCiphertextHistory(accountId,target,signal,activationId,after,4)
  if(!result.trustStamp)throw Error("Missing synchronized device trust scope.")
  return {rows:result.messages,after:result.nextAfter,hasMore:result.hasMore,trustStamp:result.trustStamp}
}
// The old journal has no session binding. An explicit signature from
// the original sending device can confirm ONE signed historical event.
// It never authorizes room keys, newer messages or readiness challenges.
type PriorAction = {id: string; mode: "issue" | "obtain"; code?: string; result?: string}
function priorMessageStatement(direct: DirectRoomContext, event: Pick<DirectHistoryEvent, "senderAccountId" | "senderDeviceId" | "peerAccountId" | "eventId" | "fingerprint" | "expiresAt">) {
  return JSON.stringify(["chatplus-prior-message-confirmation-v1",location.origin,
    direct.generation,direct.activationId,direct.roomId,event.senderAccountId,
    event.senderDeviceId,event.peerAccountId,event.eventId,event.fingerprint,event.expiresAt])
}

async function verifyPriorConfirmation(statement: string, ed25519: string, code: string) {
  if (!/^[A-Za-z0-9+/]{85}[AQgw]$/.test(code)) return false
  const key = await crypto.subtle.importKey("raw", decodeB64(ed25519), {name:"Ed25519"},false,["verify"])
  return crypto.subtle.verify("Ed25519",key,decodeB64(code),new TextEncoder().encode(statement))
}

export async function confirmEarlierMessage(accountId: string, target: string, activationId: string, after: number,
  id: string, mode: "issue" | "obtain", code: string, signal: AbortSignal) {
  if (!activationId || !Number.isSafeInteger(after) || after < 0 || !id) throw Error("Invalid message selection.")
  const action: PriorAction = {id,mode,code:code.trim()}
  await readCiphertextHistory(accountId,target,signal,activationId,after,1,action)
  if (!action.result) throw Error("Unable to confirm this earlier message.")
  return action.result
}

async function readCiphertextHistory(accountId:string,target:string,signal?:AbortSignal,directActivationId?:string,startAfter=0,directPages=1,prior?:PriorAction):Promise<{messages:TestMessageView[];nextAfter:number;hasMore:boolean;trustStamp?:string}>{

  const result=await withRegisteredBrowser(accountId,async(scope,identity,_devices,machine,version,_authenticatedAt,_intake,priorBefore)=>{
    const sdk=await import("@matrix-org/matrix-sdk-crypto-wasm")
    const directory=await queryPeer(machine,scope,identity,accountId,version,target,signal)
    const direct=directActivationId?await activeDirectRoomContext(accountId,target,directActivationId,directory.context.generation,signal):null
    const roomId=direct?.roomId||directory.context.roomId
    let historyBatch:Promise<ReturnType<typeof legacyMigrationBatchSchema.parse>>|undefined
    async function consumedBatch(){
      const response=await fetch("/api/e2ee/legacy-migration-approval",{method:"POST",credentials:"same-origin",
        cache:"no-store",redirect:"error",signal,headers:{"Content-Type":"application/json"},
        body:JSON.stringify({action:"metadata",peerAccountId:target})})
      if(!response.ok)throw Error("History batch unavailable.")
      return legacyMigrationBatchSchema.parse((await response.json()).batch)
    }
    const ownUser="@u_"+scope+":chatplus.invalid"
    const pins=await readPins(scope,identity.deviceId)
    const active=_devices.filter(d=>d.revokedAt===null)
    const comparedSiblings=active.filter(d=>d.deviceId!==identity.deviceId&&comparisonStatus(d,pins.find(p=>p.deviceId===d.deviceId))==="matched")
    if(comparedSiblings.length){
      const ownDirectory=validateOwnDeviceDirectory(await signedDistribution(machine,scope,accountId,version,identity.deviceId,accountId,"","query",undefined,signal),ownUser,active)
      signal?.throwIfAborted()
      const query=machine.queryKeysForUsers([new sdk.UserId(ownUser)])
      if(!query.id)throw new Error("Missing native sibling directory query.")
      await machine.markRequestAsSent(query.id,query.type,JSON.stringify(ownDirectory))
    }
    // Current public device identities AND comparison states are included
    // in the stamp. A changed pin, roster, account session or activation
    // invalidates previously decrypted in-memory synchronization rows.
    const trustStamp=direct?await sha256Text(JSON.stringify([direct.activationId,direct.generation,identity.deviceId,identity.ed25519,identity.curve25519,version,
      directory.devices.map(d=>[d.deviceId,d.ed25519,d.curve25519,d.comparison]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))),
      active.map(d=>[d.deviceId,d.ed25519,d.curve25519,d.deviceId===identity.deviceId?"self":comparisonStatus(d,pins.find(p=>p.deviceId===d.deviceId))]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))) ])):undefined
    const views:TestMessageView[]=[]
    const seen=new Set<string>()
    let approved: {key:string;code:string;expiresAt:number} | undefined
    let toSign: string | undefined
    let after=startAfter
    for(let i=0;i<(direct?directPages:4);i++){
      const raw=direct?await directCiphertextRequest(machine,scope,accountId,version,identity,direct,"history",{after},signal):await experimentalMessageRequest(machine,scope,accountId,version,identity,target,roomId,"history",{after},signal)
      const page=direct?validateDirectHistory(raw,direct,accountId,target,identity,after):validateExperimentalHistory(raw,roomId,accountId,target,identity,after)
      for(const event of page.events){
        signal?.throwIfAborted()
        const outgoing=event.senderAccountId===accountId
        const sender=outgoing?(event.senderDeviceId===identity.deviceId?identity:comparedSiblings.find(d=>d.deviceId===event.senderDeviceId)):directory.devices.find(d=>d.deviceId===event.senderDeviceId&&d.comparison==="matched")
        const view:TestMessageView={id:JSON.stringify([...(direct?[direct.activationId]:[]),event.senderAccountId,event.senderDeviceId,event.eventId]),sequence:event.sequence,createdAt:event.createdAt,expiresAt:event.expiresAt,outgoing,body:null,status:"unavailable"}
        if(seen.has(view.id)) throw new Error("Duplicate encrypted history identity.")
        seen.add(view.id)
        try{
          if(!sender||event.content.sender_key!==sender.curve25519) throw new Error("Unverified sender.")
          await verifyHistorySignature(event,sender.ed25519)
          // Locally originated messages have no inbound event. A sibling
          // device still needs an independent, accepted delivery.
          const ownMessage = outgoing && event.senderDeviceId === identity.deviceId
          const earlier = direct && "activationId" in event && priorBefore !== undefined &&
            Number.isSafeInteger(priorBefore) && priorBefore <= Date.now() &&
            direct.activatedAt < priorBefore && event.createdAt < priorBefore &&
            event.proof.timestamp < priorBefore && event.queuedAt < priorBefore
            ? priorMessageStatement(direct,event) : undefined
          let restored: typeof approved
          if (direct && !ownMessage) {
            const binding = directSessionKey(scope, identity, target, event.senderAccountId, sender, direct, event.content.session_id)
            if (!earlier || (await journalRead(binding)) !== undefined) {
              await requireDirectSession(binding)
            } else {
              const key = JSON.stringify(["prior-message-v1",binding,event.fingerprint])
              const stored = await journalRead<{code:string;expiresAt:number}>(key)
              const supplied = prior?.mode === "obtain" && prior.id === view.id ? prior.code : undefined
              const code = supplied || (stored?.expiresAt === event.expiresAt ? stored.code : undefined)
              if (!code || !await verifyPriorConfirmation(earlier,sender.ed25519,code)) {
                view.priorConfirmation = "obtain"
                throw Error("An original-device confirmation is required for this message.")
              }
              if (supplied) restored = {key,code,expiresAt:event.expiresAt}
            }
          }
          const user=outgoing?ownUser:directory.user
          // Bind the Matrix event identifier to sender device and signed event
          // identity, not an untrusted sequence or server timestamp.
          const eventHash=hex(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(view.id))))
          const decrypted=await machine.decryptRoomEvent(JSON.stringify({type:"m.room.encrypted",sender:user,event_id:"$"+eventHash+":chatplus.invalid",origin_server_ts:event.createdAt,content:event.content}),new sdk.RoomId(roomId),new sdk.DecryptionSettings(sdk.TrustRequirement.Untrusted))
          if(decrypted.sender?.toString()!==user||decrypted.senderDevice?.toString()!==sender.deviceId||
            String(decrypted.senderCurve25519Key)!==sender.curve25519||String(decrypted.senderClaimedEd25519Key)!==sender.ed25519) throw new Error("Decrypted sender mismatch.")
          const payload=JSON.parse(decrypted.event)
          if(direct&&payload.type===LEGACY_MIGRATION_EVENT_TYPE){
            const batch=await (historyBatch??=consumedBatch())
            const author=batch.participants.find(p=>p.accountId===event.senderAccountId)
            if(!author||author.deviceId!==sender.deviceId||author.ed25519!==sender.ed25519||author.curve25519!==sender.curve25519||
              batch.origin!==location.origin||batch.roomId!==roomId||batch.generation!==direct.generation||
              batch.activationId!==direct.activationId||event.createdAt<batch.issuedAt||event.createdAt>=batch.expiresAt)
              throw Error("Unexpected historical sender or room.")
            const copy=await validateLegacyMigrationPayload({origin:batch.origin,actor:event.senderAccountId,peer:outgoing?target:accountId,
              generation:direct.generation,activationId:direct.activationId,roomId,migrationId:batch.migrationId,checkpoint:batch.checkpoint},
              payload.content,event.senderAccountId,event.eventId)
            view.body=copy.body
            view.importedAt=copy.original.timestamp
          }else if(payload.type!=="m.room.message")throw Error("Encrypted event type mismatch.")
          else if(direct){
            const content=parseDirectPlaintext(payload.content,event.senderAccountId,direct.activationId,event.eventId)
            view.body=content.body
            view.action=content.action
            view.reference={activationId:direct.activationId,senderAccountId:event.senderAccountId,senderDeviceId:event.senderDeviceId,eventId:event.eventId,fingerprint:event.fingerprint}
          }else{
            const content=testMessageContent.parse(payload.content)
            if(content.chatplus_event_id!==event.eventId)throw Error("Encrypted event identity mismatch.")
            view.body=content.body
          }
          view.status="decrypted"
          if (earlier && ownMessage) {
            view.priorConfirmation = "issue"
            if (prior?.mode === "issue" && prior.id === view.id) toSign = earlier
          }
          if (restored) approved = restored
        }catch{ /* Never show unauthenticated or undecryptable plaintext. */ }
        signal?.throwIfAborted()
        views.push(view)
      }
      after=page.nextAfter
      if(direct&&(i===directPages-1||!page.hasMore)){
        await activeDirectRoomContext(accountId,target,direct.activationId,direct.generation,signal)
        signal?.throwIfAborted()
        if (prior && toSign && prior.mode === "issue") {
          const signature = (await machine.sign(toSign)).getSignature(new sdk.UserId(ownUser),new sdk.DeviceKeyId("ed25519:"+identity.deviceId))
          if (!signature) throw Error("Could not sign the selected message.")
          prior.result = signature.toBase64()
        } else if (prior && approved && approved.expiresAt > Date.now() && prior.mode === "obtain") {
          await journalWrite(approved.key,{code:approved.code,expiresAt:approved.expiresAt})
          prior.result = "confirmed"
        }
        return {messages:views,nextAfter:after,hasMore:page.hasMore,trustStamp}
      }
      if(!direct&&!page.hasMore){
        if(await experimentalRoomId(accountId,target,signal)!==roomId)throw new Error("Experimental room changed. Refresh to retry.")
        return {messages:views,nextAfter:after,hasMore:false}
      }
    }
    throw new Error("Experimental history changed during retrieval. Refresh to retry.")
  },Boolean(signal&&(!directActivationId||prior)),signal)
  signal?.throwIfAborted()
  if(result===null) throw new Error("Register this browser first.")
  return result
}


// Signed maintenance is independent of consent opt-in so disabling
// submission cannot prevent invalidating previously submitted evidence.
async function readinessMaintenance(machine:Machine,scope:string,actor:string,version:number,identity:EnrollmentPublicIdentity,target:string,generation:string,action:"readiness-context"|"invalidate"){
  const sdk=await import("@matrix-org/matrix-sdk-crypto-wasm")
  const proof:ConsentProof={action,deviceId:identity.deviceId,peerAccountId:target,generation,timestamp:Date.now(),nonce:hex(crypto.getRandomValues(new Uint8Array(32)))}
  const signature=(await machine.sign(consentStatement(location.origin,actor,version,proof))).getSignature(new sdk.UserId("@u_"+scope+":chatplus.invalid"),new sdk.DeviceKeyId("ed25519:"+identity.deviceId))
  if(!signature)throw new Error("Unable to sign readiness maintenance.")
  const payload=consentRequestSchema.parse({...proof,signature:signature.toBase64()})
  const response=await fetch("/api/e2ee/consent",{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(15000)})
  if(!response.ok)throw new Error("Unable to synchronize readiness. Retry before changing the session.")
  const status=consentStatusSchema.parse(await response.json())
  if(status.generation!==generation)throw new Error("Friendship changed during readiness maintenance.")
  return status
}

// Signed, non-activating consent. The exact current peer roster must be
// independently compared before proposing or accepting. The server checks
// both full active registries again; incomplete public-key directories fail.
export async function experimentalConsent(accountId:string,target:string,action:"status"|"initialize-friendship"|"propose"|"accept"|"cancel"|"attest"|"approve-preparation"|"commit-staging-pilot"|"commit-production-direct",offerId?:string,expectedGeneration?:string,activationRevision?:string,directPreparation=false,expectedCandidate?:string):Promise<ConsentStatus>{
  const result=await withRegisteredBrowser(accountId,async(scope,identity,devices,machine,version)=>{
    if(!Number.isSafeInteger(version)||version<0)throw new Error("Invalid device session.")
    const sdk=await import("@matrix-org/matrix-sdk-crypto-wasm")
    const context=await experimentalRoomContext(accountId,target)
    if(action!=="status"&&expectedGeneration!==context.generation)throw new Error("Friendship changed. Refresh consent status and approve again.")
    const proof:ConsentProof={action,deviceId:identity.deviceId,peerAccountId:target,generation:context.generation,timestamp:Date.now(),nonce:hex(crypto.getRandomValues(new Uint8Array(32)))}
    if(action==="propose"||action==="accept"){
      const peer=await queryPeer(machine,scope,identity,accountId,version,target)
      if(peer.context.generation!==context.generation)throw new Error("Friendship changed during consent preparation.")
      if(!peer.devices.length||peer.devices.some(d=>d.comparison!=="matched"))throw new Error("Compare every peer device before recording consent.")
      const ownPins=await readPins(scope,identity.deviceId)
      const active=devices.filter(d=>d.revokedAt===null)
      if(active.some(d=>d.deviceId!==identity.deviceId&&comparisonStatus(d,ownPins.find(pin=>pin.deviceId===d.deviceId))!=="matched"))throw new Error("Compare all other active devices on your account before recording consent.")
      proof.ownRoster=active.map(({deviceId,ed25519,curve25519})=>({deviceId,ed25519,curve25519}))
      proof.peerRoster=recipientSnapshot(peer.devices)
    }
    if(action==="attest"){
      await assertOlmClaimSettled(scope,identity.deviceId,target)
      await assertOlmClaimSettled(scope,identity.deviceId,accountId)
      const directory=await queryPeer(machine,scope,identity,accountId,version,target)
      if(directory.context.generation!==context.generation||!directory.devices.length||directory.devices.some(d=>d.comparison!=="matched"))throw new Error("Compare the current peer devices first.")
      const snapshot=recipientSnapshot(directory.devices)
      const current=await readinessMaintenance(machine,scope,accountId,version,identity,target,context.generation,"readiness-context")
      if(current.state!=="agreed"||current.offerId!==offerId)throw new Error("Consent changed. Refresh status.")
      const prepared=directPreparation?await directPreparationContext(machine,scope,identity,accountId,version,target,context.generation):null
      if(prepared&&(prepared.activationId!==current.directPreparationId||prepared.readinessEpoch!==current.readinessEpoch))throw new Error("Direct preparation changed. Refresh status.")
      const roomId=prepared?.roomId||context.roomId
      const marker=await journalRead<TestSessionMarker>(JSON.stringify([prepared?"direct-preparation-session":"test-session",scope,identity.deviceId,target,roomId]))
      if(!marker||marker.expiresAt<=Date.now()||JSON.stringify(marker.recipients)!==JSON.stringify(snapshot))throw new Error("Exchange the current room key first.")
      if(prepared)proof.directPreparationId=prepared.activationId
      const confirmations:SessionConfirmation[]=[]
      for(const recipient of snapshot){
        const evidence=await journalRead<PendingSessionEvidence>(sessionReadinessKey(scope,identity.deviceId,target,recipient.deviceId,roomId))
        if(!evidence?.confirmation||!await verifiedSessionConfirmation(accountId,target,evidence,{roomId,sessionId:marker.sessionId,senderDeviceId:identity.deviceId,sender:identity,recipient,generation:context.generation,readinessEpoch:current.readinessEpoch}))throw new Error("Every peer device must confirm this test session for the current readiness epoch.")
        confirmations.push(evidence.confirmation)
      }
      const siblings=await comparedSiblingSnapshot(scope,identity,devices)
      if(JSON.stringify(marker.ownRecipients||[])!==JSON.stringify(siblings))throw new Error("Rotate and exchange the test key for the current sibling devices.")
      const siblingConfirmations:SessionConfirmation[]=[]
      for(const recipient of siblings){
        const evidence=await journalRead<PendingSessionEvidence>(sessionReadinessKey(scope,identity.deviceId,target,recipient.deviceId,roomId,true))
        if(!evidence?.confirmation||!await verifiedSessionConfirmation(accountId,accountId,evidence,{roomId,sessionId:marker.sessionId,senderDeviceId:identity.deviceId,sender:identity,recipient,generation:context.generation,readinessEpoch:current.readinessEpoch}))throw new Error("Every sibling device must confirm the same test session for the current readiness epoch.")
        siblingConfirmations.push(evidence.confirmation)
      }
      proof.confirmations=confirmations
      proof.siblingConfirmations=siblingConfirmations
      proof.offerId=offerId
    }
    if(action==="propose")proof.offerId=hex(crypto.getRandomValues(new Uint8Array(16)))
    if(action==="accept"||action==="cancel")proof.offerId=offerId
    if(action==="approve-preparation"||action==="commit-staging-pilot"||action==="commit-production-direct"){
      await assertOlmClaimSettled(scope,identity.deviceId,target)
      await assertOlmClaimSettled(scope,identity.deviceId,accountId)
      if(!offerId||!activationRevision)throw new Error("Refresh the activation preparation snapshot first.")
      proof.offerId=offerId
      proof.activationRevision=activationRevision
      if(action==="commit-staging-pilot"||action==="commit-production-direct"){
        const prepared=await directPreparationContext(machine,scope,identity,accountId,version,target,context.generation)
        if(!expectedCandidate||prepared.activationId!==expectedCandidate)throw Error("Direct candidate changed. Refresh consent.")
        const directory=await queryPeer(machine,scope,identity,accountId,version,target)
        const roster=recipientSnapshot(directory.devices),siblings=await comparedSiblingSnapshot(scope,identity,devices)
        const marker=await journalRead<TestSessionMarker>(JSON.stringify(["direct-preparation-session",scope,identity.deviceId,target,prepared.roomId]))
        if(!marker||marker.expiresAt<=Date.now()||directory.devices.some(d=>d.comparison!=="matched")||JSON.stringify(marker.recipients)!==JSON.stringify(roster)||JSON.stringify(marker.ownRecipients||[])!==JSON.stringify(siblings))throw Error("Current direct preparation keys are unavailable.")
        proof.directPreparationId=expectedCandidate
      }
      if((await directDraftKeys(accountId,target)).length){
        throw Error("This browser has queued ordinary messages. Review them with your contact before approving encryption. No drafts were changed.")
      }
    }
    proof.timestamp=Date.now()
    const signature=(await machine.sign(consentStatement(location.origin,accountId,version,proof))).getSignature(new sdk.UserId("@u_"+scope+":chatplus.invalid"),new sdk.DeviceKeyId("ed25519:"+identity.deviceId))
    if(!signature)throw new Error("Unable to sign consent request.")
    const payload=consentRequestSchema.parse({...proof,signature:signature.toBase64()})
    const response=await fetch("/api/e2ee/consent",{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)})
    const data=await response.json()
    if(!response.ok)throw new Error(data.message||"Consent request failed.")
    const status=consentStatusSchema.parse(data)
    if(status.plaintextBlocked||(status.state==="agreed"&&status.pilotCutover?.committed)){
      await rememberDirectPolicy([accountId,target].sort().join("--"),"reserved")
    }
    if(action==="initialize-friendship"){
      const updated=await experimentalRoomContext(accountId,target)
      if(context.generation!==""||!status.generation||status.generation!==updated.generation||status.state!=="none"||status.plaintextBlocked)throw new Error("Friendship changed. Refresh consent status.")
      return status
    }
    if(status.generation!==context.generation||await experimentalRoomId(accountId,target)!==context.roomId)throw new Error("Friendship changed. Refresh consent status.")
    return status
  })
  if(result===null)throw new Error("Register this browser first.")
  return result
}


type PendingSessionEvidence=SessionEvidence & {packet:PendingProbe}
const sessionReadinessKey=(scope:string,deviceId:string,target:string,targetId:string,roomId:string,sibling=false)=>JSON.stringify(["test-session-evidence",scope,deviceId,target,targetId,roomId,...(sibling?["sibling"]:[])])
async function comparedSiblingSnapshot(scope:string,identity:EnrollmentPublicIdentity,devices:RemoteDevice[]){
  const pins=await readPins(scope,identity.deviceId)
  const siblings:PeerDevice[]=devices.filter(d=>d.revokedAt===null&&d.deviceId!==identity.deviceId).map(d=>({...d,comparison:comparisonStatus(d,pins.find(p=>p.deviceId===d.deviceId))}))
  if(siblings.some(d=>d.comparison!=="matched"))throw new Error("Compare all active sibling devices first.")
  return recipientSnapshot(siblings)
}
async function sha256Text(value:string){
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value))))
}
async function verifiedSessionConfirmation(accountId:string,target:string,evidence:PendingSessionEvidence|undefined,binding:Parameters<typeof sessionConfirmationCurrent>[1]){
  if(!evidence||!sessionConfirmationCurrent(evidence,binding)||!evidence.confirmation)return false
  try{
    const confirmation:SessionConfirmation=sessionConfirmationSchema.parse(evidence.confirmation)
    const key=await crypto.subtle.importKey("raw",decodeB64(binding.recipient.ed25519),{name:"Ed25519"},false,["verify"])
    return await crypto.subtle.verify("Ed25519",key,decodeB64(confirmation.signature),new TextEncoder().encode(sessionConfirmationStatement(location.origin,accountId,target,confirmation)))
  }catch{return false}
}

// The random challenge is encrypted inside Megolm, then that ciphertext is
// carried inside authenticated Olm. Only a hash commitment and encrypted
// packet are journalled by the sender; the receipt travels inside Olm.
export async function challengeExperimentalSession(accountId:string,target:string,targetId:string,sibling=false,directPreparation=false){
  const result=await withRegisteredBrowser(accountId,async(scope,identity,_devices,machine,version)=>{
    await assertOlmClaimSettled(scope,identity.deviceId,target)
    await assertOlmClaimSettled(scope,identity.deviceId,accountId)
    const sdk=await import("@matrix-org/matrix-sdk-crypto-wasm")
    const directory=await queryPeer(machine,scope,identity,accountId,version,target)
    if(!directory.devices.length||directory.devices.some(d=>d.comparison!=="matched"))throw new Error("Compare all current peer devices.")
    const snapshot=recipientSnapshot(directory.devices)
    const siblings=await comparedSiblingSnapshot(scope,identity,_devices)
    const recipient=(sibling?siblings:snapshot).find(d=>d.deviceId===targetId)
    const recipientAccount=sibling?accountId:target
    const generation=directory.context.generation
    const prepared=directPreparation?await directPreparationContext(machine,scope,identity,accountId,version,target,generation):null
    const roomId=prepared?.roomId||directory.context.roomId
    const markerKey=JSON.stringify([prepared?"direct-preparation-session":"test-session",scope,identity.deviceId,target,roomId])
    const marker=await journalRead<TestSessionMarker>(markerKey)
    if(!recipient||!marker||marker.expiresAt<=Date.now()||JSON.stringify(marker.recipients)!==JSON.stringify(snapshot)||JSON.stringify(marker.ownRecipients||[])!==JSON.stringify(siblings))throw new Error("Rotate and exchange the test room key for all current devices first.")
    const device=sibling?(await matchedDiagnosticDevice(machine,scope,identity,_devices,accountId,version,accountId,targetId)).device:await machine.getDevice(new sdk.UserId(directory.user),new sdk.DeviceId(targetId))
    if(!device||device.ed25519Key?.toBase64()!==recipient.ed25519||device.curve25519Key?.toBase64()!==recipient.curve25519)throw new Error("Compared recipient device unavailable.")
    await pruneJournal()
    const key=sessionReadinessKey(scope,identity.deviceId,target,targetId,roomId,sibling)
    const current=await readinessMaintenance(machine,scope,accountId,version,identity,target,generation,"readiness-context")
    const readinessEpoch=current.state==="agreed"?current.readinessEpoch:""
    if(prepared&&(current.state!=="agreed"||current.directPreparationId!==prepared.activationId||readinessEpoch!==prepared.readinessEpoch))throw new Error("Direct preparation changed. Refresh and retry.")
    let evidence=await journalRead<PendingSessionEvidence>(key)
    if(evidence&&!sessionEvidenceCurrent(evidence,{roomId,sessionId:marker.sessionId,senderDeviceId:identity.deviceId,recipient,readinessEpoch}))evidence=undefined
    const binding={roomId,sessionId:marker.sessionId,senderDeviceId:identity.deviceId,sender:identity,recipient,generation,readinessEpoch}
    if(await verifiedSessionConfirmation(accountId,recipientAccount,evidence,binding))return prepared?"This recipient confirmed the direct preparation session.":"This recipient has confirmed the current experimental session."
    if(evidence?.confirmedAt||evidence?.confirmation)evidence=undefined
    if(!evidence){
      const metadata=sessionChallengeMetadata.parse({readinessEpoch,challengeId:hex(crypto.getRandomValues(new Uint8Array(16))),roomId,sessionId:marker.sessionId,senderDeviceId:identity.deviceId,recipientDeviceId:targetId,expiresAt:Math.min(marker.expiresAt,Date.now()+SESSION_CHALLENGE_TTL_MS)})
      const value=sessionSecretSchema.parse({...metadata,secret:hex(crypto.getRandomValues(new Uint8Array(32)))})
      const ciphertext=megolmCiphertextSchema.parse(JSON.parse(await machine.encryptRoomEvent(new sdk.RoomId(roomId),SESSION_CHALLENGE_TYPE,JSON.stringify(value))))
      if(ciphertext.session_id!==marker.sessionId||ciphertext.device_id!==identity.deviceId||ciphertext.sender_key!==identity.curve25519){
        await journalWrite(markerKey,undefined)
        await readinessMaintenance(machine,scope,accountId,version,identity,target,generation,"invalidate")
        throw new Error("SDK rotated the session. Exchange the new test key first.")
      }
      const sealed=await device.encryptToDeviceEvent(SESSION_CHALLENGE_TYPE,{...metadata,ciphertext})
      const commitment=await sha256Text(sessionCommitmentInput(location.origin,accountId,recipientAccount,value))
      evidence={...sessionEvidenceSchema.parse({...metadata,recipient,commitment}),packet:{eventId:hex(crypto.getRandomValues(new Uint8Array(16))),createdAt:Date.now(),envelope:extractOlmEnvelope(JSON.parse(sealed),identity.curve25519,recipient.curve25519)}}
      await journalWrite(key,evidence)
    }
    if(evidence.packet.envelope.senderKey!==identity.curve25519||evidence.packet.envelope.recipientKey!==recipient.curve25519)throw new Error("Stored challenge identity changed.")
    const reply=await eventRequest(machine,scope,accountId,version,identity,recipientAccount,targetId,generation,"send",evidence.packet,sibling?target:undefined,prepared?.activationId)
    if(reply.state==="discarded"){
      await journalWrite(key,undefined)
      throw new Error("Peer discarded the interrupted challenge. Start a fresh challenge.")
    }
    if(reply.state!=="pending"&&reply.state!=="acknowledged")throw new Error("Invalid challenge queue receipt.")
    return prepared?"Direct preparation challenge queued. Retrieve direct preparation events on both browsers.":"Encrypted session challenge queued. The recipient must retrieve test events, then retrieve the response on this browser."
  })
  if(result===null)throw new Error("Register this browser first.")
  return result
}

export async function inspectExperimentalSessionReadiness(accountId:string,target:string,directPreparation=false){
  const result=await withRegisteredBrowser(accountId,async(scope,identity,_devices,machine,version)=>{
    const directory=await queryPeer(machine,scope,identity,accountId,version,target)
    const snapshot=recipientSnapshot(directory.devices)
    const prepared=directPreparation?await directPreparationContext(machine,scope,identity,accountId,version,target,directory.context.generation):null
    const roomId=prepared?.roomId||directory.context.roomId
    const marker=await journalRead<TestSessionMarker>(JSON.stringify([prepared?"direct-preparation-session":"test-session",scope,identity.deviceId,target,roomId]))
    const siblings=await comparedSiblingSnapshot(scope,identity,_devices)
    if(!marker||marker.expiresAt<=Date.now()||!snapshot.length||directory.devices.some(d=>d.comparison!=="matched")||JSON.stringify(marker.recipients)!==JSON.stringify(snapshot)||JSON.stringify(marker.ownRecipients||[])!==JSON.stringify(siblings))return "No current compared experimental session. Exchange a new test room key."
    const current=await readinessMaintenance(machine,scope,accountId,version,identity,target,directory.context.generation,"readiness-context")
    const readinessEpoch=current.state==="agreed"?current.readinessEpoch:""
    if(prepared&&(current.state!=="agreed"||current.directPreparationId!==prepared.activationId||readinessEpoch!==prepared.readinessEpoch))throw new Error("Direct preparation changed.")
    const assertCurrent=async()=>{
      const actual=prepared?(await directPreparationContext(machine,scope,identity,accountId,version,target,directory.context.generation)).roomId:await experimentalRoomId(accountId,target)
      if(actual!==roomId)throw new Error("Room changed during readiness inspection.")
    }
    let confirmed=0
    for(const recipient of snapshot){
      const evidence=await journalRead<PendingSessionEvidence>(sessionReadinessKey(scope,identity.deviceId,target,recipient.deviceId,roomId))
      if(await verifiedSessionConfirmation(accountId,target,evidence,{roomId,sessionId:marker.sessionId,senderDeviceId:identity.deviceId,sender:identity,recipient,generation:directory.context.generation,readinessEpoch}))confirmed++
    }
    await assertCurrent()
    let siblingConfirmed=0
    for(const recipient of siblings){
      const evidence=await journalRead<PendingSessionEvidence>(sessionReadinessKey(scope,identity.deviceId,target,recipient.deviceId,roomId,true))
      if(await verifiedSessionConfirmation(accountId,accountId,evidence,{roomId,sessionId:marker.sessionId,senderDeviceId:identity.deviceId,sender:identity,recipient,generation:directory.context.generation,readinessEpoch}))siblingConfirmed++
    }
    await assertCurrent()
    return confirmed+" of "+snapshot.length+" peer and "+siblingConfirmed+" of "+siblings.length+" sibling device(s) confirmed this "+(prepared?"direct preparation":"experimental")+" session. Real chat activation remains unavailable."
  })
  if(result===null)throw new Error("Register this browser first.")
  return result
}


export type SasAction="refresh"|"request"|"accept-request"|"start"|"accept-sas"|"confirm"|"mismatch"|"cancel"
export type SasView={phase:"idle"|"waiting"|"accept-request"|"start"|"accept-sas"|"compare"|"confirmed"|"done"|"cancelled";flowId:string;expiresAt:number;emoji:{symbol:string;description:string}[];decimals:number[]}
export type SasController={act:(action:SasAction,comparedBinding?:string)=>Promise<SasView>;close:()=>void}

// Keep a single native machine alive for a single interactive ceremony.
// Never persist ephemeral SAS state or automatically confirm a comparison.
// Existing manual pins are intentionally not modified by this experiment.
export function openExperimentalSas(accountId:string,target:string,targetId:string,signal?:AbortSignal):Promise<SasController>{
  const aborter=new AbortController()
  const stop=()=>aborter.abort()
  if(signal?.aborted)stop()
  signal?.addEventListener("abort",stop,{once:true})
  const deadline=Date.now()+600_000
  let timer=window.setTimeout(stop,600_000)
  const bounded=()=>AbortSignal.any([aborter.signal,AbortSignal.timeout(15_000)])
  return new Promise((resolve,reject)=>{
    let opened=false
    void withRegisteredBrowser(accountId,async(scope,identity,_devices,machine,version,authenticatedAt)=>{
      const sessionIdentity=sasSessionIdentity(accountId,version,authenticatedAt)
      if(!sessionIdentity)throw Error("Verification requires a complete authenticated session.")
      const sdk=await import("@matrix-org/matrix-sdk-crypto-wasm")
      aborter.signal.throwIfAborted()
      const initial=await queryPeer(machine,scope,identity,accountId,version,target,bounded())
      aborter.signal.throwIfAborted()
      const peer=initial.devices.find(d=>d.deviceId===targetId)
      if(!peer||peer.comparison==="changed"||peer.comparison==="revoked")throw Error("Peer identity unavailable or changed.")
      const generation=initial.context.generation
      let peerCancelled=false
      let nativeCompletion=false
      let flowId="",expiresAt=0,closed=false,running=false,finishRequested=false
      let release!:()=>void
      const lifetime=new Promise<void>(done=>{release=done})
      const close=()=>{closed=true;finishRequested=true;stop();if(!running)release()}
      aborter.signal.addEventListener("abort",close,{once:true})
      const updateExpiry=(serverExpiry:number)=>{
        if(expiresAt>0&&expiresAt!==serverExpiry)throw Error("Verification expiry changed.")
        expiresAt=serverExpiry
        window.clearTimeout(timer)
        timer=window.setTimeout(stop,Math.max(0,sasEffectiveExpiry(deadline,expiresAt)-Date.now()))
      }
      const ensureLive=()=>{
        aborter.signal.throwIfAborted()
        if(closed||Date.now()>=sasEffectiveExpiry(deadline,expiresAt))throw Error("Verification session expired or closed.")
      }
      const currentDevice=async()=>{
        ensureLive()
        const account=await request(undefined,bounded())
        ensureLive()
        if(closed||account.enabled!==true||account.sasEnabled!==true||sasSessionIdentity(account.accountId,account.authVersion,account.authenticatedAt)!==sessionIdentity||
          !Array.isArray(account.devices)||!account.devices.some((d:RemoteDevice)=>d.deviceId===identity.deviceId&&d.ed25519===identity.ed25519&&d.curve25519===identity.curve25519&&d.revokedAt===null))throw Error("Verification account or device changed.")
        const directory=await queryPeer(machine,scope,identity,accountId,version,target,bounded())
        ensureLive()
        if(directory.context.generation!==generation)throw Error("Friendship changed during verification.")
        const found=directory.devices.find(d=>d.deviceId===targetId)
        if(!found||found.ed25519!==peer.ed25519||found.curve25519!==peer.curve25519||found.comparison==="changed"||found.comparison==="revoked")throw Error("Verification peer keys changed.")
        const device=await machine.getDevice(new sdk.UserId(initial.user),new sdk.DeviceId(targetId))
        if(!device||device.ed25519Key?.toBase64()!==peer.ed25519||device.curve25519Key?.toBase64()!==peer.curve25519)throw Error("Native verification device unavailable.")
        return device
      }
      async function transport(action:"send"|"pull"|"ack",fields:{flowId?:string;eventId?:string;event?:SasEvent}={}){
        ensureLive()
        const proof:SasProof={action,deviceId:identity.deviceId,peerAccountId:target,peerDeviceId:targetId,generation,timestamp:Date.now(),nonce:hex(crypto.getRandomValues(new Uint8Array(32))),...fields}
        const signature=(await machine.sign(sasStatement(location.origin,accountId,version,proof))).getSignature(new sdk.UserId("@u_"+scope+":chatplus.invalid"),new sdk.DeviceKeyId("ed25519:"+identity.deviceId))
        if(!signature)throw Error("Cannot sign verification request.")
        ensureLive()
        const payload=sasRequestSchema.parse({...proof,signature:signature.toBase64()})
        const response=await fetch("/api/e2ee/sas",{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload),signal:bounded()})
        ensureLive()
        if(!response.ok)throw Error("Verification transport rejected the request. Start a new session after expiry.")
        const data=await response.json()
        ensureLive()
        return data
      }
      async function verifyIncoming(item:QueuedSas){
        const signed=reconstructSasSend(item)
        const key=await crypto.subtle.importKey("raw",decodeB64(peer!.ed25519),{name:"Ed25519"},false,["verify"])
        if(!await crypto.subtle.verify("Ed25519",key,decodeB64(item.proof.signature),new TextEncoder().encode(sasStatement(location.origin,target,item.proof.authVersion,signed))))throw Error("Invalid peer verification signature.")
        if(await sha256Text(sasEventIdentity(location.origin,target,signed))!==item.fingerprint)throw Error("Invalid verification event fingerprint.")
      }
      const req=()=>flowId?machine.getVerificationRequest(new sdk.UserId(initial.user),flowId):undefined
      const sas=()=>{
        const value=flowId?machine.getVerification(new sdk.UserId(initial.user),flowId):undefined
        if(value===undefined)return undefined
        if(!(value instanceof sdk.Sas)||value.otherUserId.toString()!==initial.user||value.otherDeviceId.toString()!==targetId||value.flowId!==flowId)throw Error("Unexpected native verification flow.")
        return value
      }
      async function send(packet:unknown,mark=false){
        ensureLive()
        if(!(packet instanceof sdk.ToDeviceRequest))throw Error("Unsupported verification SDK request.")
        const event=extractSasEvent(packet,initial.user,targetId,flowId,identity.deviceId)
        const eventId=hex(crypto.getRandomValues(new Uint8Array(16)))
        const receipt=sasQueueReceipt.parse(await transport("send",{flowId,eventId,event}))
        if(receipt.flowId!==flowId||receipt.eventId!==eventId)throw Error("Unexpected verification receipt.")
        if(mark){
          if(!packet.id)throw Error("Missing native request ID.")
          await machine.markRequestAsSent(packet.id,packet.type,"{}")
        }
      }
      async function flush(){
        // Only explicitly supported automatic key/done/cancel requests for
        // this exact flow. Never forward unrelated SDK or signature uploads.
        for(const packet of await machine.outgoingRequests()){
          if(!(packet instanceof sdk.ToDeviceRequest)||!["m.key.verification.key","m.key.verification.done","m.key.verification.cancel"].includes(packet.event_type))continue
          const body=JSON.parse(packet.body)
          if(body.messages?.[initial.user]?.[targetId]?.transaction_id!==flowId)continue
          await send(packet,true)
        }
      }
      async function pull(){
        const page=validateSasPull(await transport("pull",flowId?{flowId}:{}),accountId,identity.deviceId,target,targetId,generation)
        if(!page.active){
          if(flowId)throw Error("Verification transaction expired or invalidated.")
          return
        }
        if(flowId&&flowId!==page.flowId)throw Error("Verification transaction changed.")
        if(!flowId){
          // A cancelled flow may have outlived the previous browser. Verify
          // and acknowledge its sole cancellation without importing SDK state.
          if(page.events.length===1&&page.events[0].event.type==="m.key.verification.cancel"){
            const item=page.events[0]
            await verifyIncoming(item)
            ensureLive()
            flowId=page.flowId
            updateExpiry(page.expiresAt)
            const receipt=sasQueueReceipt.parse(await transport("ack",{flowId,eventId:item.eventId}))
            if(receipt.state!=="acknowledged"||receipt.flowId!==flowId||receipt.eventId!==item.eventId)throw Error("Invalid cancellation acknowledgement.")
            peerCancelled=true
            return
          }
          if(page.events[0]?.event.type!=="m.key.verification.request")throw Error("Previous verification cannot be resumed. Wait for expiry.")
          flowId=page.flowId
        }
        updateExpiry(page.expiresAt)
        for(const item of page.events){
          ensureLive()
          // The SDK may evict completed transactions from its active lookup.
          // Hold the exact live SAS and request while importing the final packet.
          const finishing = item.event.type === "m.key.verification.done"
          const prior = finishing ? req() : undefined
          const comparison = finishing ? sas() : undefined
          if (finishing && (!prior || prior.otherUserId.toString() !== initial.user ||
            prior.otherDeviceId?.toString() !== targetId || prior.flowId !== flowId ||
            !comparison?.haveWeConfirmed())) throw Error("No confirmed native verification for final packet.")
          await verifyIncoming(item)
          if(await experimentalRoomId(accountId,target,bounded())!==initial.context.roomId)throw Error("Friendship changed before importing verification.")
          ensureLive()
          await machine.receiveSyncChanges(JSON.stringify([{sender:initial.user,type:item.event.type,content:item.event.content}]),new sdk.DeviceLists(),new Map())
          const request=req()
          const cancellation=item.event.type==="m.key.verification.cancel"&&page.events.length===1
          if (request && (request.otherUserId.toString() !== initial.user || request.flowId !== flowId ||
            (request.otherDeviceId && request.otherDeviceId.toString() !== targetId))) throw Error("Verification identity changed.")
          if (finishing) {
            const completedRequest = request ?? prior
            const completedSession = sas() ?? comparison
            if (!completedRequest?.isDone() || !completedSession?.isDone() ||
              completedRequest.isCancelled() || completedSession.isCancelled() || completedRequest.timedOut())
              throw Error("Native verification did not complete.")
            nativeCompletion = true
          } else if (!cancellation && request?.otherDeviceId?.toString() !== targetId) {
            throw Error("Native verification rejected the transaction.")
          }
          const receipt=sasQueueReceipt.parse(await transport("ack",{flowId,eventId:item.eventId}))
          if(receipt.state!=="acknowledged"||receipt.flowId!==flowId||receipt.eventId!==item.eventId)throw Error("Invalid verification acknowledgement.")
          if(cancellation){peerCancelled=true;return}
        }
        await flush()
      }
      function view():SasView{
        const request=req(),session=sas()
        const base={flowId,expiresAt:sasEffectiveExpiry(deadline,expiresAt),emoji:[] as SasView["emoji"],decimals:[] as number[]}
        if(!flowId)return {...base,phase:"idle"}
        if(nativeCompletion)return {...base,phase:"done"}
        if(!request||request.timedOut()||request.isCancelled()||session?.isCancelled())return {...base,phase:"cancelled"}
        if(request.isDone()&&session?.isDone())return {...base,phase:"done"}
        if(session?.haveWeConfirmed())return {...base,phase:"confirmed"}
        if(session?.canBePresented()){
          const emoji=(session.emoji()||[]).map(e=>({symbol:e.symbol,description:e.description}))
          const decimals=Array.from(session.decimals()||[])
          const comparison:SasView={...base,phase:"compare",emoji,decimals}
          if(!sasComparisonBinding(comparison))throw Error("Native SAS comparison is unavailable.")
          return comparison
        }
        if(session&&!session.hasBeenAccepted()&&request.weStarted())return {...base,phase:"accept-sas"}
        if(!session&&request.isReady()&&!request.weStarted())return {...base,phase:"start"}
        if(!session&&!request.weStarted()&&!request.isReady())return {...base,phase:"accept-request"}
        return {...base,phase:"waiting"}
      }
      const act=async(action:SasAction,comparedBinding?:string)=>{
        if(closed||running)throw Error("Verification session unavailable or busy.")
        running=true
        try{
          const device=await currentDevice()
          await pull()
          ensureLive()
          if(peerCancelled){
            close()
            return {phase:"cancelled",flowId,expiresAt,emoji:[],decimals:[]} as SasView
          }
          const state=view()
          const request=req(),session=sas()
          if(action==="request"){
            if(state.phase!=="idle")throw Error("A verification transaction already exists.")
            const [created,packet]=await device.requestVerification([sdk.VerificationMethod.SasV1])
            flowId=created.flowId
            await send(packet)
            await pull()
          }else if(action==="accept-request"){
            if(state.phase!=="accept-request"||!request)throw Error("No incoming verification request.")
            await send(request.acceptWithMethods([sdk.VerificationMethod.SasV1]))
          }else if(action==="start"){
            if(state.phase!=="start"||!request)throw Error("Verification not ready.")
            const result=await request.startSas()
            if(!result)throw Error("Cannot start native SAS.")
            await send(result[1])
          }else if(action==="accept-sas"){
            if(state.phase!=="accept-sas"||!session)throw Error("No native SAS to accept.")
            await send(session.accept())
          }else if(action==="confirm"){
            if(state.phase!=="compare"||!matchesSasComparison(state,comparedBinding)||!session||expiresAt<=Date.now())throw Error("Compare the current symbols before confirming.")
            if(await experimentalRoomId(accountId,target,bounded())!==initial.context.roomId)throw Error("Friendship changed before verification confirmation.")
            ensureLive()
            const requests=await session.confirm()
            if(requests.some(packet=>!(packet instanceof sdk.ToDeviceRequest)))throw Error("Unexpected native verification upload.")
            for(const packet of requests)await send(packet)
          }else if(action==="mismatch"||action==="cancel"){
            if(!request||state.phase==="done"||state.phase==="cancelled")throw Error("No cancellable verification.")
            if(action==="mismatch"&&(state.phase!=="compare"||!matchesSasComparison(state,comparedBinding)||!session))throw Error("No current comparison.")
            const packet=action==="mismatch"?session!.cancelWithCode("m.mismatched_sas"):request.cancel()
            if(packet)await send(packet)
          }
          await flush()
          ensureLive()
          const result=view()
          if(result.phase==="done"){
            const verified=await currentDevice()
            if(!verified.isLocallyTrusted())throw Error("Native verification did not establish local device trust.")
          }
          if(result.phase==="done"||result.phase==="cancelled")close()
          return result
        }catch(cause){
          // An ambiguous SDK/HTTP transition must never be replayed under a
          // new event ID. End this ceremony, rather than guessing its state.
          close()
          throw cause
        }finally{running=false;if(finishRequested)release()}
      }
      try{
        await currentDevice()
        opened=true
        resolve({act,close})
        await lifetime
      }finally{aborter.signal.removeEventListener("abort",close)}
      return true
    },true,bounded()).then(result=>{if(!result&&!opened)reject(Error("Register this browser first."))}).catch(cause=>{if(!opened)reject(cause)}).finally(()=>{window.clearTimeout(timer);signal?.removeEventListener("abort",stop)})
  })
}


import {legacyMigrationApprovalStatement,legacyMigrationBatchSchema} from "./legacy-migration-approval"
import {verifyLegacyReviewResponse} from "./legacy-migration-manifest"

export type LegacyReview=Awaited<ReturnType<typeof verifyLegacyReviewResponse>>

export async function reviewPilotHistory(accountId:string,target:string,activationId:string,signal:AbortSignal,confirmed?:LegacyReview){
  const result=await withRegisteredBrowser(accountId,async(scope,identity,devices,machine,version)=>{
    const directory=await queryPeer(machine,scope,identity,accountId,version,target,signal)
    const direct=await activeDirectRoomContext(accountId,target,activationId,directory.context.generation,signal)
    const peer=directory.devices[0]
    if(devices.filter(d=>d.revokedAt===null).length!==1||directory.devices.length!==1||!peer||peer.comparison!=="matched")
      throw Error("Single verified devices required.")
    async function post(body:object){
      signal.throwIfAborted()
      const response=await fetch("/api/e2ee/legacy-migration-approval",{
        method:"POST",credentials:"same-origin",cache:"no-store",redirect:"error",signal,
        headers:{"Content-Type":"application/json"},body:JSON.stringify({...body,peerAccountId:target}),
      })
      if(!response.ok)throw Error("Review unavailable.")
      return response.json()
    }
    const raw=await post({action:"review"})
    // Only the server knows the peer session revision. Bind it across
    // review and submit while checking both public keys independently.
    const revision=legacyMigrationBatchSchema.parse(raw.batch).participants.find(p=>p.accountId===target)?.authVersion
    if(revision===undefined)throw Error("Missing peer revision.")
    const origin=location.origin
    if(origin!=="https://chatplus-git-staging-soumya100s-projects.vercel.app")throw Error("Staging only.")
    const context={origin,generation:direct.generation,activationId,roomId:direct.roomId,
      self:{accountId,deviceId:identity.deviceId,curve25519:identity.curve25519,ed25519:identity.ed25519,authVersion:version},
      peer:{accountId:target,deviceId:peer.deviceId,curve25519:peer.curve25519,ed25519:peer.ed25519,authVersion:revision}} as const
    const current=await verifyLegacyReviewResponse(raw,context)
    signal.throwIfAborted()
    if(!confirmed)return current
    const statement=legacyMigrationApprovalStatement(current.batch,accountId)
    if(current.approvedByMe||confirmed.approvedByMe||legacyMigrationApprovalStatement(confirmed.batch,accountId)!==statement)
      throw Error("Review changed.")
    await verifyLegacyReviewResponse(confirmed,context)
    const sdk=await import("@matrix-org/matrix-sdk-crypto-wasm")
    const ensureLive=()=>{
      signal.throwIfAborted()
      if(document.hidden||Date.now()>=current.batch.expiresAt)throw Error("Review expired.")
    }
    ensureLive()
    const signature=(await machine.sign(statement)).getSignature(new sdk.UserId("@u_"+scope+":chatplus.invalid"),new sdk.DeviceKeyId("ed25519:"+identity.deviceId))
    if(!signature)throw Error("Signing unavailable.")
    ensureLive()
    const receipt=await verifyLegacyReviewResponse(await post({action:"approve",challenge:current.batch.challenge,
      approval:{accountId,deviceId:identity.deviceId,signature:signature.toBase64()}}),context)
    if(!receipt.approvedByMe||legacyMigrationApprovalStatement(receipt.batch,accountId)!==statement)throw Error("Review not confirmed.")
    return receipt
  },true,signal)
  if(!result)throw Error("Registered browser required.")
  return result
}

import {LEGACY_MIGRATION_EVENT_TYPE,validateLegacyMigrationPayload,prepareLegacyMigrationPayload,migrationTransition,type MigrationJournalAction,type MigrationJournalBinding,type MigrationJournalEntry} from "./legacy-migration-contract"

// Internal staging storage only. This operation grants no send authority.
// A single strict transaction serializes competing tabs for the same event.
export async function updateMigrationJournal(binding:MigrationJournalBinding,action:MigrationJournalAction){
  if(location.origin!=="https://chatplus-git-staging-soumya100s-projects.vercel.app")throw Error("Staging required.")
  const pinned=structuredClone(binding),operation=structuredClone(action)
  const key=JSON.stringify(["legacy-import-out",pinned.eventId])
  const db=await openDatabase()
  try{
    return await new Promise<MigrationJournalEntry|undefined>((resolve,reject)=>{
      const tx=db.transaction(EVENT_JOURNAL,"readwrite",{durability:"strict"})
      const store=tx.objectStore(EVENT_JOURNAL),request=store.get(key)
      let result:MigrationJournalEntry|undefined
      request.onsuccess=()=>{
        try{
          result=migrationTransition(pinned,request.result,operation)
          if(operation.kind!=="read"&&result)store.put(result,key)
        }catch{tx.abort()}
      }
      tx.oncomplete=()=>resolve(result?.state==="reserved"&&operation.kind==="read"?{...result,token:""}:result)
      tx.onabort=tx.onerror=()=>reject(Error("Migration journal unavailable or transition blocked."))
    })
  }finally{db.close()}
}

export function reconcilePilotHistory(accountId:string,target:string,activationId:string,review:LegacyReview,sourceId:string,signal:AbortSignal){
  return pilotHistoryEvent(accountId,target,activationId,review,sourceId,signal,false)
}

export async function deliverPilotHistory(accountId:string,target:string,activationId:string,review:LegacyReview,sourceId:string,signal:AbortSignal){
  if(!review.deliveryReady||!review.approvedByMe||!review.approvedByPeer||document.hidden)throw Error("Delivery unavailable.")
  const expected=legacyMigrationApprovalStatement(review.batch,accountId)
  const current=await reviewPilotHistory(accountId,target,activationId,signal)
  if(!current.deliveryReady||legacyMigrationApprovalStatement(current.batch,accountId)!==expected)throw Error("Approved history changed.")
  return pilotHistoryEvent(accountId,target,activationId,current,sourceId,signal,true)
}

async function pilotHistoryEvent(accountId:string,target:string,activationId:string,review:LegacyReview,sourceId:string,signal:AbortSignal,deliver:boolean){
  const origin=location.origin
  if(origin!=="https://chatplus-git-staging-soumya100s-projects.vercel.app")throw Error("Staging required.")
  const snapshot=structuredClone(review)
  const result=await withRegisteredBrowser(accountId,async(scope,identity,devices,machine,version)=>{
    const directory=await queryPeer(machine,scope,identity,accountId,version,target,signal)
    const direct=await activeDirectRoomContext(accountId,target,activationId,directory.context.generation,signal)
    const peer=directory.devices[0]
    const revision=snapshot.batch.participants.find(p=>p.accountId===target)?.authVersion
    if(revision===undefined||devices.filter(d=>d.revokedAt===null).length!==1||
      directory.devices.length!==1||!peer||peer.comparison!=="matched")throw Error("Verified devices required.")
    const {batch,manifest}=await verifyLegacyReviewResponse(snapshot,{
      origin,generation:direct.generation,activationId,roomId:direct.roomId,
      self:{accountId,deviceId:identity.deviceId,ed25519:identity.ed25519,curve25519:identity.curve25519,authVersion:version},
      peer:{accountId:target,deviceId:peer.deviceId,ed25519:peer.ed25519,curve25519:peer.curve25519,authVersion:revision},
    })
    const row=manifest.find(r=>r.id===sourceId&&r.senderId===accountId)
    if(!row)throw Error("Reviewed author message required.")
    const payload=await prepareLegacyMigrationPayload({origin,actor:accountId,peer:target,generation:direct.generation,
      activationId,roomId:direct.roomId,migrationId:batch.migrationId,checkpoint:batch.checkpoint},row)
    const {eventId}=payload
    const binding={eventId,checkpoint:batch.checkpoint,manifestDigest:batch.manifestDigest,deviceId:identity.deviceId,senderKey:identity.curve25519}
    signal.throwIfAborted()
    let entry=await updateMigrationJournal(binding,{kind:"read"})
    if(!entry&&deliver){
      const live=()=>{
        signal.throwIfAborted()
        if(document.hidden||Date.now()>=batch.expiresAt||!snapshot.deliveryReady)throw Error("Delivery window closed.")
      }
      live()
      await assertOlmClaimSettled(scope,identity.deviceId,target)
      await assertOlmClaimSettled(scope,identity.deviceId,accountId)
      const sdk=await import("@matrix-org/matrix-sdk-crypto-wasm")
      const roomId=direct.roomId,recipients=recipientSnapshot(directory.devices)
      const markerKey=JSON.stringify(["direct-preparation-session",scope,identity.deviceId,target,roomId])
      const marker=await journalRead<TestSessionMarker>(markerKey)
      const pending=await directPending(JSON.stringify(["direct-message-out",scope,identity.deviceId,target,roomId]))
      const readiness=experimentalComposerState({identity,peer:recipients,siblings:[],pending,marker,now:Date.now(),retentionMs:EXPERIMENTAL_MESSAGE_RETENTION_MS})
      if(pending||!marker||readiness.kind!=="ready"||directRotationNeeded(marker,recipients,[],Date.now()))
        throw Error("Prepare the current direct session before importing.")
      const token=hex(crypto.getRandomValues(new Uint8Array(16)))
      live()
      await updateMigrationJournal(binding,{kind:"reserve",token})
      // Count this use before the SDK ratchet advances. A crash can overcount
      // one rotation slot, but cannot grant an extra use or allow re-encryption.
      await journalWrite(markerKey,{...marker,sentCount:(marker.sentCount??0)+1})
      live()
      const content=megolmCiphertextSchema.parse(JSON.parse(await machine.encryptRoomEvent(
        new sdk.RoomId(roomId),LEGACY_MIGRATION_EVENT_TYPE,JSON.stringify(payload))))
      if(content.session_id!==marker.sessionId||content.device_id!==identity.deviceId||content.sender_key!==identity.curve25519){
        await journalUpdate([[markerKey,undefined]])
        throw Error("Direct session changed.")
      }
      const message:PendingTestMessage={eventId,createdAt:Date.now(),recipients,ownRecipients:[],content}
      const fingerprint=await sha256Text(directMessageIdentity(origin,accountId,{...message,action:"send",
        deviceId:identity.deviceId,peerAccountId:target,roomId,activationId} as DirectSend))
      entry=await updateMigrationJournal(binding,{kind:"stage",token,content,fingerprint})
      if(entry?.state!=="pending"||entry.fingerprint!==fingerprint)throw Error("Ciphertext not committed.")
      live()
      const reply=await directCiphertextRequest(machine,scope,accountId,version,identity,direct,"send",message,signal)
      if(reply.eventId!==eventId||!Number.isSafeInteger(reply.sequence)||reply.sequence<1||typeof reply.duplicate!=="boolean")
        throw Error("Unexpected encrypted delivery response.")
    }
    if(!entry)return "missing" as const
    if(entry.state!=="pending")return entry.state
    if(document.hidden||Date.now()>=batch.expiresAt)throw Error("Review expired.")
    const receipt=directReceiptSchema.parse(await directCiphertextRequest(machine,scope,accountId,version,identity,direct,
      "receipt",{eventId,fingerprint:entry.fingerprint},signal))
    signal.throwIfAborted()
    if(document.hidden||Date.now()>=batch.expiresAt)throw Error("Review expired.")
    const updated=await updateMigrationJournal(binding,{kind:"receipt",receipt})
    if(!updated||updated.state==="reserved")throw Error("Unexpected journal state.")
    return updated.state
  },true,signal)
  if(!result)throw Error("Registered browser required.")
  return result
}

// Read only bindings from this batch. Never return ciphertext to the UI.
async function migrationBindings(batch:LegacyReview["batch"],identity:EnrollmentPublicIdentity){
  const db=await openDatabase()
  try{
    return await new Promise<MigrationJournalBinding[]>((resolve,reject)=>{
      const tx=db.transaction(EVENT_JOURNAL,"readonly")
      const prefix='["legacy-import-out",'
      const cursor=tx.objectStore(EVENT_JOURNAL).openCursor(IDBKeyRange.bound(prefix,prefix+"\uffff"))
      const rows:MigrationJournalBinding[]=[]
      cursor.onsuccess=()=>{
        const item=cursor.result
        if(!item)return
        const binding=item.value?.binding
        if(binding?.manifestDigest===batch.manifestDigest&&binding.checkpoint===batch.checkpoint&&
          binding.deviceId===identity.deviceId&&binding.senderKey===identity.curve25519){
          if(rows.length>=batch.messageCount||item.key!==JSON.stringify(["legacy-import-out",binding.eventId])){
            tx.abort()
            return
          }
          rows.push(binding)
        }
        item.continue()
      }
      tx.oncomplete=()=>resolve(rows)
      tx.onabort=tx.onerror=()=>reject(Error("Cannot inspect migration journal."))
    })
  }finally{db.close()}
}

// A consumed batch can outlive the short approval window. Only signed
// receipt queries are allowed here, even when the server returns unknown.
export async function recoverPilotReceipts(accountId:string,target:string,activationId:string,signal:AbortSignal,after=""){
  const live=()=>{
    signal.throwIfAborted()
    if(document.hidden||location.origin!=="https://chatplus-git-staging-soumya100s-projects.vercel.app")throw Error("Recovery unavailable.")
  }
  live()
  const result=await withRegisteredBrowser(accountId,async(scope,identity,devices,machine,version)=>{
    const response=await fetch("/api/e2ee/legacy-migration-approval",{method:"POST",credentials:"same-origin",cache:"no-store",
      redirect:"error",signal,headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"metadata",peerAccountId:target})})
    if(!response.ok)throw Error("Consumed batch unavailable.")
    const batch=legacyMigrationBatchSchema.parse((await response.json()).batch)
    const directory=await queryPeer(machine,scope,identity,accountId,version,target,signal)
    const direct=await activeDirectRoomContext(accountId,target,activationId,directory.context.generation,signal)
    const own=batch.participants.find(p=>p.accountId===accountId)
    const other=batch.participants.find(p=>p.accountId===target)
    const peer=directory.devices[0]
    if(batch.origin!==location.origin||batch.generation!==direct.generation||batch.activationId!==activationId||
      batch.roomId!==direct.roomId||accountId===target||!own||!other||own.authVersion!==version||
      devices.filter(d=>d.revokedAt===null).length!==1||directory.devices.length!==1||peer?.comparison!=="matched"||
      own.deviceId!==identity.deviceId||own.ed25519!==identity.ed25519||own.curve25519!==identity.curve25519||
      other.deviceId!==peer.deviceId||other.ed25519!==peer.ed25519||other.curve25519!==peer.curve25519)
      throw Error("Recovery context changed.")
    const counts={pending:0,accepted:0,reserved:0,unchecked:0,next:""}
    const rows=await migrationBindings(batch,identity)
    const offset=rows.findIndex(row=>row.eventId===after)+1
    let remaining=10,last=""
    for(const binding of [...rows.slice(offset),...rows.slice(0,offset)]){
      live()
      let entry=await updateMigrationJournal(binding,{kind:"read"})
      if(!entry)throw Error("Journal changed.")
      if(entry.state==="pending"){
        if(!remaining){counts.unchecked++;counts.next=last;continue}
        last=binding.eventId
        remaining--
        live()
        const receipt=directReceiptSchema.parse(await directCiphertextRequest(machine,scope,accountId,version,identity,direct,
          "receipt",{eventId:binding.eventId,fingerprint:entry.fingerprint},signal))
        live()
        entry=await updateMigrationJournal(binding,{kind:"receipt",receipt})
        if(!entry||entry.state==="reserved")throw Error("Journal changed.")
      }
      counts[entry.state]++
    }
    return counts
  },true,signal)
  if(!result)throw Error("Registered browser required.")
  return result
}
