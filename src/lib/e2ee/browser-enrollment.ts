"use client"

import { validateEnrollmentStatement, type EnrollmentPublicIdentity, type EnrollmentChallenge } from "./enrollment-contract"
import { comparePublicIdentity, publicIdentityCode, comparisonStatus, type IdentityPin } from "./identity-comparison"

type LocalDevice = { scope: string; deviceId: string; storeSecret: string }
type RemoteDevice = EnrollmentPublicIdentity & { revokedAt: number | null }
const DB_NAME = "chatplus-e2ee-local-devices"
const STORE = "identities"
const COMPARISONS = "identity-comparisons"

const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
async function accountScope(accountId: string) {
  if (!window.isSecureContext || !crypto.subtle || !window.indexedDB || !navigator.locks) throw new Error("This browser does not support secure enrollment storage and locking.")
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([location.origin, accountId])))))
}
function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 2)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, { keyPath: "scope" })
      if (!request.result.objectStoreNames.contains(COMPARISONS)) request.result.createObjectStore(COMPARISONS)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(new Error("Unable to access local encryption storage."))
    request.onblocked = () => reject(new Error("Close other ChatPlus tabs and retry."))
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
async function request(body?: object) {
  const response = await fetch("/api/e2ee/devices", {
    cache: "no-store", credentials: "same-origin",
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
    const machine = await sdk.OlmMachine.initialize(new sdk.UserId(matrixUser), new sdk.DeviceId(record.deviceId), "chatplus-e2ee-" + scope, record.storeSecret)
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

async function readPins(scope: string, deviceId: string): Promise<IdentityPin[]> {
  const db = await openDatabase()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(COMPARISONS, "readonly")
      const get = tx.objectStore(COMPARISONS).get(JSON.stringify([scope, deviceId]))
      get.onsuccess = () => resolve(Array.isArray(get.result) ? get.result : [])
      get.onerror = () => reject(new Error("Unable to load local identity comparisons."))
    })
  } finally { db.close() }
}
async function writePins(scope: string, deviceId: string, pins: IdentityPin[]) {
  const db = await openDatabase()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(COMPARISONS, "readwrite")
      tx.objectStore(COMPARISONS).put(pins, JSON.stringify([scope, deviceId]))
      tx.oncomplete = () => resolve()
      tx.onabort = tx.onerror = () => reject(new Error("Unable to save local identity comparisons."))
    })
  } finally { db.close() }
}

// Read only existing browser identities. Never create a new device or send
// private keys when inspecting/comparing the directory. Require the current
// browser's actual SDK keys to match its active registry entry.
async function withRegisteredBrowser<T>(accountId: string, fn: (scope: string, identity: EnrollmentPublicIdentity, devices: RemoteDevice[], machine: import("@matrix-org/matrix-sdk-crypto-wasm").OlmMachine) => Promise<T>): Promise<T | null> {
  const scope = await accountScope(accountId)
  return navigator.locks.request("chatplus-e2ee:" + scope, async () => {
    const directory = await request()
    if (directory.enabled !== true || directory.accountId !== accountId || !Array.isArray(directory.devices)) throw new Error("Encryption registry is unavailable for this account.")
    const devices = directory.devices as RemoteDevice[]
    const record = await localRecord(scope, false)
    if (!record) return null
    const own = devices.find(device => device.deviceId === record.deviceId)
    if (!own || own.revokedAt !== null) return null
    const sdk = await import("@matrix-org/matrix-sdk-crypto-wasm")
    await sdk.initAsync()
    const machine = await sdk.OlmMachine.initialize(new sdk.UserId("@u_" + scope + ":chatplus.invalid"), new sdk.DeviceId(record.deviceId), "chatplus-e2ee-" + scope, record.storeSecret)
    try {
      const identity = { deviceId: record.deviceId, name: own.name, ed25519: machine.identityKeys.ed25519.toBase64(), curve25519: machine.identityKeys.curve25519.toBase64() }
      if (own.ed25519 !== identity.ed25519 || own.curve25519 !== identity.curve25519) throw new Error("Local browser keys do not match the registry. Verification stopped.")
      return await fn(scope, identity, devices, machine)
    } finally { machine.close() }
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
    if (data.encryptionActive !== false || !Number.isInteger(remaining) || remaining < 0 || remaining > Object.keys(bundle.one_time_keys).length) throw new Error("Unexpected key publication response.")
    await machine.markRequestAsSent(pending.id, pending.type, JSON.stringify({ one_time_key_counts: data.one_time_key_counts }))
    return "Initial public keys published. Message encryption remains inactive."
  })
  if (result === null) throw new Error("Register this browser first.")
  return result
}
