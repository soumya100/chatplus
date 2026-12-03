"use client"

import { nanoid } from "nanoid"
import { validateCommunityRequestId } from "./community-request-id"

// Only a SHA-256 digest and random retry ID are persisted; no message text,
// credentials, or draft content is stored. Scope includes authenticated user.
const prefix = "chatplus:community-request:v1:"
export type PendingRequest = { key: string; requestId: string }

export class ExpiredCommunityRequestError extends Error {
  constructor(readonly pending: PendingRequest) {
    super("This pending request has expired. Check the community history before creating a new activity.")
    this.name = "ExpiredCommunityRequestError"
  }
}

async function requestKey(scope: string, payload: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([scope, payload]))
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  return prefix + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
}

function openStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("chatplus-community-retries", 1)
    request.onupgradeneeded = () => request.result.createObjectStore("pending", { keyPath: "key" })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(new Error("Retry storage is unavailable. No request was sent."))
    request.onblocked = () => reject(new Error("Retry storage is blocked. Close other tabs and retry."))
  })
}

export async function reserveCommunityRequest(scope: string, payload: unknown): Promise<PendingRequest> {
  const key = await requestKey(scope, payload)
  const db = await openStore()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("pending", "readwrite")
      const store = tx.objectStore("pending")
      let pending: PendingRequest
      let expired = false
      const existing = store.get(key)
      existing.onsuccess = () => {
        if (existing.result) {
          pending = existing.result as PendingRequest
          if (validateCommunityRequestId(pending.requestId) !== "valid") {
            expired = true
            tx.abort()
          }
          return
        }
        pending = { key, requestId: `v1-${Date.now()}-${nanoid()}` }
        store.add(pending)
      }
      tx.oncomplete = () => resolve(pending)
      tx.onerror = () => reject(new Error("Unable to save retry ID. No request was sent."))
      tx.onabort = () => reject(expired ? new ExpiredCommunityRequestError(pending) : new Error("Unable to reserve retry ID. No request was sent."))
    })
  } finally { db.close() }
}

export async function completeCommunityRequest(pending: PendingRequest): Promise<void> {
  const db = await openStore()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("pending", "readwrite")
      const store = tx.objectStore("pending")
      const existing = store.get(pending.key)
      existing.onsuccess = () => {
        if (existing.result?.requestId === pending.requestId) store.delete(pending.key)
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(new Error("Unable to clear completed retry ID."))
      tx.onabort = () => reject(new Error("Unable to clear completed retry ID."))
    })
  } finally { db.close() }
}

// Called only after the user explicitly reviews history and discards an
// expired record. Discarding never submits a new request by itself.
export async function discardExpiredCommunityRequest(pending: PendingRequest): Promise<void> {
  if (validateCommunityRequestId(pending.requestId) === "valid") throw new Error("A valid pending retry cannot be discarded here.")
  await completeCommunityRequest(pending)
}
