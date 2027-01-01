// Transactional intake for the encrypted IndexedDB backend of Matrix WASM
// 19.1.0. Only called while holding the account's exclusive Web Lock.
// Copy opaque structured-clone records, never export or re-encode secrets.
// Recheck this layout and the restart tests before upgrading the SDK.
const layout = [
  ["::matrix-sdk-crypto-meta", 1],
  ["::matrix-sdk-crypto", 107],
] as const

export type DeviceStore = {scope: string; deviceId: string; storeSecret: string; active?: string; pending?: string; priorHistoryBefore?: number}

function slotName(record: DeviceStore, slot?: string) {
  if (!/^[a-f0-9]{64}$/.test(record.scope) || !/^[a-f0-9]{32}$/.test(record.deviceId) ||
      !/^[a-f0-9]{64}$/.test(record.storeSecret) ||
      (slot !== undefined && !/^[a-f0-9]{32}$/.test(slot))) throw Error("Invalid encrypted storage record.")
  const prefix = "chatplus-e2ee-" + record.scope
  return slot === undefined ? prefix : prefix + "-" + record.deviceId + "-" + slot
}

export function activeStoreName(record: DeviceStore) {
  if (record.pending !== undefined) {
    slotName(record, record.pending)
    if (record.pending === record.active) throw Error("Invalid pending encrypted store.")
  }
  return slotName(record, record.active)
}

function open(name: string, version: number, template?: IDBDatabase): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version)
    let abandoned = false
    let fresh = false
    const failed = () => { abandoned = true; reject(Error("Cannot open isolated encryption storage.")) }
    req.onerror = req.onblocked = failed
    req.onupgradeneeded = event => {
      if (!template || event.oldVersion !== 0 || abandoned) { req.transaction?.abort(); return }
      fresh = true
      const tx = template.transaction(Array.from(template.objectStoreNames), "readonly")
      for (const name of Array.from(template.objectStoreNames)) {
        const original = tx.objectStore(name)
        if (original.autoIncrement || original.keyPath !== null) { req.transaction?.abort(); return }
        const dest = req.result.createObjectStore(name)
        for (const key of Array.from(original.indexNames)) {
          const index = original.index(key)
          dest.createIndex(key, index.keyPath, {unique: index.unique, multiEntry: index.multiEntry})
        }
      }
    }
    req.onsuccess = () => {
      const db = req.result
      if (abandoned || (template && !fresh) || !db.objectStoreNames.length) { db.close(); failed(); return }
      db.onversionchange = () => db.close()
      resolve(db)
    }
  })
}

function completed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(Error("Unable to copy encrypted storage. Check local storage space."))
  })
}

async function copyTable(source: IDBDatabase, dest: IDBDatabase, name: string) {
  // Bound live memory. Each batch has an independent strict write transaction.
  const batch = 64
  let range: IDBKeyRange | undefined
  for (;;) {
    const read = source.transaction(name, "readonly")
    const table = read.objectStore(name)
    const keys = table.getAllKeys(range, batch)
    const values = table.getAll(range, batch)
    await completed(read)
    if (keys.result.length !== values.result.length) throw Error("Incomplete encrypted storage snapshot.")
    if (!keys.result.length) break
    const write = dest.transaction(name, "readwrite", {durability: "strict"})
    const output = write.objectStore(name)
    try {
      for (const [i, key] of keys.result.entries()) output.add(values.result[i], key)
    } catch (error) { write.abort(); throw error }
    await completed(write)
    if (keys.result.length < batch) break
    range = IDBKeyRange.lowerBound(keys.result[keys.result.length - 1], true)
  }
}

export async function copyForIntake(record: DeviceStore) {
  const sourceName = activeStoreName(record)
  if (record.pending === undefined) throw Error("Missing isolated store reservation.")
  const destName = slotName(record, record.pending)
  for (const [suffix, version] of layout) {
    const source = await open(sourceName + suffix, version)
    try {
      const dest = await open(destName + suffix, version, source)
      try {
        for (const name of Array.from(source.objectStoreNames)) await copyTable(source, dest, name)
      } finally { dest.close() }
    } finally { source.close() }
  }
  return destName
}

// Only a detached, randomly named slot in this account may be retired.
// Never delete the original enrollment database or the committed store.
export async function retirePending(record: DeviceStore) {
  activeStoreName(record)
  if (record.pending === undefined) return
  const name = slotName(record, record.pending)
  for (const [suffix] of layout) {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(name + suffix)
      req.onsuccess = () => resolve()
      req.onblocked = req.onerror = () => reject(Error("Close other ChatPlus tabs and retry encryption storage cleanup."))
    })
  }
}
