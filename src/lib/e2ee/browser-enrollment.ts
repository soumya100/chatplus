"use client"

import { validateEnrollmentStatement, type EnrollmentPublicIdentity, type EnrollmentChallenge } from "./enrollment-contract"

type LocalDevice = { scope: string; deviceId: string; storeSecret: string }
type RemoteDevice = EnrollmentPublicIdentity & { revokedAt: number | null }
const DB_NAME = "chatplus-e2ee-local-devices"
const STORE = "identities"

const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
async function accountScope(accountId: string) {
  if (!window.isSecureContext || !crypto.subtle || !window.indexedDB || !navigator.locks) throw new Error("This browser does not support secure enrollment storage and locking.")
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([location.origin, accountId])))))
}
function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "scope" })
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
