"use client"

import { useCallback, useEffect, useState } from "react"
import { startRegistration } from "@simplewebauthn/browser"
import { KeyRound } from "lucide-react"

type Passkey = { id: string; name: string; createdAt: number; lastUsedAt: number | null }

export default function PasskeySettings() {
  const [enabled, setEnabled] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [keys, setKeys] = useState<Passkey[]>([])
  const [name, setName] = useState("")
  const [editing, setEditing] = useState<string | null>(null)
  const [revoking, setRevoking] = useState<Passkey | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const load = useCallback(async () => {
    const response = await fetch("/api/auth/passkeys", { cache: "no-store" })
    const data = await response.json()
    if (!response.ok) throw new Error(data.message || "Unable to load passkeys.")
    setEnabled(data.enabled === true)
    setKeys(Array.isArray(data.passkeys) ? data.passkeys : [])
    setLoaded(true)
  }, [])
  useEffect(() => { void load().catch(() => { setError("Unable to load passkeys."); setLoaded(true) }) }, [load])

  async function request(payload: object) {
    const response = await fetch("/api/auth/passkeys", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.message || "Passkey operation failed.")
    return data
  }

  async function perform(action: "add" | "rename" | "revoke") {
    if (busy) return
    setBusy(true)
    setError("")
    setMessage("")
    try {
      const label = name.trim()
      if (action !== "revoke" && (!label || label.length > 64)) throw new Error("Enter a name up to 64 characters.")
      if (action === "add") {
        if (!window.PublicKeyCredential) throw new Error("This browser does not support passkeys.")
        const { options, challengeId } = await request({ action: "options" })
        const response = await startRegistration({ optionsJSON: options })
        await request({ action: "verify", challengeId, response, name: label })
      } else if (action === "rename" && editing) {
        await request({ action: "rename", id: editing, name: label })
      } else if (action === "revoke" && revoking) {
        await request({ action: "revoke", id: revoking.id })
      } else {
        throw new Error("Select a passkey first.")
      }
      setName("")
      setEditing(null)
      setRevoking(null)
      setMessage(action === "add" ? "Passkey added." : action === "rename" ? "Passkey renamed." : "Passkey revoked.")
      await load()
    } catch (cause) {
      setError(cause instanceof Error && cause.name !== "NotAllowedError" ? cause.message : "Passkey operation was cancelled or could not be completed.")
    } finally { setBusy(false) }
  }

  if (loaded && !enabled && !error) return null
  const inputClass = "w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm dark:border-zinc-700 dark:bg-zinc-950 dark:text-white"
  const buttonClass = "rounded-xl border border-slate-300 px-3 py-2 text-sm font-medium disabled:opacity-50 dark:border-zinc-700"
  return (
    <section aria-labelledby="passkeys-heading" className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex items-start gap-3">
        <KeyRound className="h-6 w-6 text-indigo-500" aria-hidden="true" />
        <div><h2 id="passkeys-heading" className="font-semibold text-slate-900 dark:text-white">Passkeys</h2>
          <p className="mt-1 text-sm text-slate-500 dark:text-zinc-400">Sign in using your fingerprint, face, device PIN or security key. Your biometrics never leave your device.</p></div>
      </div>
      {error && <p role="alert" className="text-sm text-red-600 dark:text-red-300">{error}</p>}
      {message && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-300">{message}</p>}
      {!loaded && <p role="status" className="text-sm">Loading passkeys…</p>}
      {enabled && <>
        <p className="text-xs text-slate-500 dark:text-zinc-400">Sign in again if your session is older than 10 minutes. You can register up to 20 passkeys.</p>
        {keys.length === 0 && <p className="text-sm text-slate-500">No passkeys registered.</p>}
        <ul className="space-y-2">
          {keys.map(key => <li key={key.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 p-3 dark:border-zinc-700">
            <div className="min-w-0"><p className="break-all text-sm font-medium dark:text-white">{key.name}</p><p className="text-xs text-slate-500">Added {new Date(key.createdAt).toLocaleDateString()} · Last used {key.lastUsedAt ? new Date(key.lastUsedAt).toLocaleDateString() : "Never"}</p></div>
            <div className="flex gap-2"><button type="button" className={buttonClass} disabled={busy || !!revoking} aria-label={"Rename " + key.name} onClick={() => { setEditing(key.id); setName(key.name) }}>Rename</button>
            <button type="button" className={buttonClass + " text-red-600 dark:text-red-300"} disabled={busy || !!revoking} aria-label={"Revoke " + key.name} onClick={() => { setRevoking(key); setEditing(null); setName("") }}>Revoke</button></div>
          </li>)}
        </ul>
        {revoking ? <div role="group" aria-label="Confirm passkey revocation" className="space-y-3 rounded-xl border border-red-200 p-4 dark:border-red-900">
          <p className="text-sm">Revoke <strong>{revoking.name}</strong>? This credential will no longer work for sign-in. It may remain visible in your device password manager.</p>
          <div className="flex gap-2"><button type="button" disabled={busy} className={buttonClass} onClick={() => setRevoking(null)}>Cancel</button><button type="button" disabled={busy} className="rounded-xl bg-red-700 px-3 py-2 text-sm text-white disabled:opacity-50" onClick={() => void perform("revoke")}>Revoke passkey</button></div>
        </div> : <form className="space-y-2" onSubmit={event => { event.preventDefault(); void perform(editing ? "rename" : "add") }}>
          <label htmlFor="passkey-name" className="block text-sm font-medium">{editing ? "New passkey name" : "Passkey name"}</label>
          <input id="passkey-name" required maxLength={64} value={name} disabled={busy} onChange={event => setName(event.target.value)} placeholder="e.g. My laptop" className={inputClass} />
          <div className="flex gap-2"><button type="submit" disabled={busy || !name.trim() || (!editing && keys.length >= 20)} className="rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50">{busy ? "Please wait…" : editing ? "Save name" : "Add passkey"}</button>
          {editing && <button type="button" disabled={busy} className={buttonClass} onClick={() => { setEditing(null); setName("") }}>Cancel</button>}</div>
        </form>}
      </>}
    </section>
  )
}
