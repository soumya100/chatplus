"use client"

import { useCallback, useEffect, useState } from "react"
import { ShieldCheck, Smartphone, Loader2, RefreshCw } from "lucide-react"
import { QRCodeSVG } from "qrcode.react"
import { enrollCurrentBrowser, inspectBrowserIdentity, saveIdentityComparison, forgetIdentityComparison, publishBrowserInitialKeys } from "@/lib/e2ee/browser-enrollment"
import type { ComparisonStatus } from "@/lib/e2ee/identity-comparison"
import type { EnrollmentPublicIdentity } from "@/lib/e2ee/enrollment-contract"

type RegisteredDevice = { deviceId: string; name: string; createdAt: number; revokedAt: number | null; trust: "unverified" }

export default function EncryptionDeviceSettings() {
  const [enabled, setEnabled] = useState(false)
  const [accountId, setAccountId] = useState("")
  const [name, setName] = useState("")
  const [localIdentity, setLocalIdentity] = useState<EnrollmentPublicIdentity | null>(null)
  const [identityCode, setIdentityCode] = useState("")
  const [comparisons, setComparisons] = useState<Record<string, ComparisonStatus>>({})
  const [comparing, setComparing] = useState<RegisteredDevice | null>(null)
  const [peerCode, setPeerCode] = useState("")
  const [confirmed, setConfirmed] = useState(false)
  const [forgetting, setForgetting] = useState<RegisteredDevice | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [devices, setDevices] = useState<RegisteredDevice[]>([])
  const [pending, setPending] = useState<RegisteredDevice | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const load = useCallback(async () => {
    const response = await fetch("/api/e2ee/devices", { cache: "no-store" })
    const data = await response.json()
    if (!response.ok) throw new Error(data.message || "Unable to load encryption devices.")
    setEnabled(data.enabled === true)
    const nextAccount = data.enabled === true && typeof data.accountId === "string" ? data.accountId : ""
    setAccountId(nextAccount)
    setLocalIdentity(null)
    setIdentityCode("")
    setComparisons({})
    setDevices(Array.isArray(data.devices) ? data.devices : [])
    setLoaded(true)
    if (nextAccount) {
      try {
        const snapshot = await inspectBrowserIdentity(nextAccount)
        setLocalIdentity(snapshot.localIdentity)
        setIdentityCode(snapshot.code)
        setComparisons(snapshot.comparisons)
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Local identity inspection failed.")
      }
    }
  }, [])
  useEffect(() => {
    void load().catch(() => { setError("Unable to load encryption devices."); setLoaded(true) })
  }, [load])

  async function enroll() {
    if (busy || !accountId || !name.trim()) return
    setBusy(true)
    setError("")
    setMessage("")
    setLocalIdentity(null)
    try {
      await enrollCurrentBrowser(accountId, name)
      await load()
      setMessage("Browser registered. Device remains unverified.")
      setName("")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to enroll browser.")
    } finally { setBusy(false) }
  }

  async function publishKeys() {
    if (!accountId || !localIdentity || busy) return
    setBusy(true)
    setError("")
    setMessage("")
    try { setMessage(await publishBrowserInitialKeys(accountId)) }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Public key publication failed.") }
    finally { setBusy(false) }
  }

  async function compare() {
    if (!comparing || !accountId || !confirmed || busy) return
    setBusy(true)
    setError("")
    setMessage("")
    try {
      await saveIdentityComparison(accountId, comparing.deviceId, peerCode)
      setComparing(null)
      setPeerCode("")
      setConfirmed(false)
      await load()
      setMessage("Public keys matched and saved on this browser. Messaging encryption remains inactive.")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Identity comparison failed.")
    } finally { setBusy(false) }
  }

  async function forget() {
    if (!forgetting || !accountId || busy) return
    setBusy(true)
    setError("")
    setMessage("")
    try {
      await forgetIdentityComparison(accountId, forgetting.deviceId)
      setForgetting(null)
      await load()
      setMessage("Local comparison removed.")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to remove comparison.")
    } finally { setBusy(false) }
  }

  async function revoke() {
    if (!pending || busy) return
    setBusy(true)
    setError("")
    setMessage("")
    try {
      const response = await fetch("/api/e2ee/devices", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "revoke", deviceId: pending.deviceId }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.message || "Unable to revoke device.")
      setPending(null)
      setMessage("Device registration revoked.")
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to revoke device.")
    } finally { setBusy(false) }
  }

  // Do not advertise an experimental feature in ordinary production settings.
  if (!enabled && !error) return null
  const active = devices.filter(device => device.revokedAt === null)
  const revoked = devices.filter(device => device.revokedAt !== null)
  return (
    <section aria-labelledby="encryption-devices-heading" className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="rounded-xl bg-indigo-500/10 p-2.5 text-indigo-600 dark:text-indigo-300"><ShieldCheck size={22} aria-hidden="true"/></span>
          <div><h2 id="encryption-devices-heading" className="font-semibold text-slate-900 dark:text-white">Encryption devices</h2>
            <p className="mt-1 text-sm text-slate-500 dark:text-zinc-400">Experimental registry · Message encryption is not active.</p></div>
        </div>
        <button type="button" disabled={busy || !loaded} onClick={() => { setError(""); void load().catch(() => setError("Unable to refresh devices.")) }} className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-slate-200 px-3 text-xs font-semibold dark:border-zinc-700 disabled:opacity-50"><RefreshCw size={15} aria-hidden="true"/>Refresh</button>
      </div>
      {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
      {message && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-300">{message}</p>}
      {enabled && <>
        <p className="text-xs text-slate-500 dark:text-zinc-400">Register this browser only on a device you control. Public-key registration does not establish peer trust. Sign in again if your session is older than 10 minutes.</p>
        <form className="space-y-2 rounded-xl border border-slate-200 p-3 dark:border-zinc-700" onSubmit={event => { event.preventDefault(); void enroll() }}>
          <label htmlFor="encryption-device-name" className="block text-sm font-medium">Register this browser</label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input id="encryption-device-name" required maxLength={64} value={name} disabled={busy} onChange={event => setName(event.target.value)} placeholder="e.g. Personal phone" className="min-w-0 flex-1 rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm dark:border-zinc-700 dark:bg-zinc-950"/>
            <button type="submit" disabled={busy || !accountId || !name.trim()} className="min-h-[44px] rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{busy ? "Working…" : "Register browser"}</button>
          </div>
          <p className="text-xs text-slate-500 dark:text-zinc-400">Clearing browser data can permanently lose these keys. Recovery and encrypted messaging are not active.</p>
        </form>
        {localIdentity && <div className="space-y-2 rounded-xl border border-slate-200 p-3 dark:border-zinc-700">
          <p className="text-sm font-medium">Initial public keys</p>
          <p className="text-xs text-slate-500 dark:text-zinc-400">Publish the signed device and one-time public keys for this browser. Key claiming, replenishment and message encryption are not active.</p>
          <button type="button" disabled={busy} onClick={() => void publishKeys()} className="min-h-[44px] rounded-xl border border-indigo-200 px-3 text-xs font-semibold text-indigo-700 disabled:opacity-50 dark:border-indigo-900 dark:text-indigo-300">Publish initial keys</button>
        </div>}
        {localIdentity && <details className="space-y-3 rounded-xl border border-slate-200 p-3 dark:border-zinc-700">
          <summary className="cursor-pointer text-sm font-medium">This browser&apos;s public identity</summary>
          <p className="text-xs text-slate-500 dark:text-zinc-400">Compare this code directly on another device you control, or transfer it using a separate trusted channel. This QR is not a verified device-linking or trust protocol. It contains public identity keys only.</p>
          <div className="w-fit rounded-xl bg-white p-3"><QRCodeSVG value={identityCode} size={176} level="M" title="Public encryption device identity, not a trust verification code"/></div>
          <button type="button" disabled={busy || !identityCode} onClick={() => void navigator.clipboard.writeText(identityCode).then(() => setMessage("Public identity code copied.")).catch(() => setError("Clipboard unavailable. Select and copy the identity code below."))} className="min-h-[44px] rounded-xl border border-slate-200 px-3 text-xs font-semibold dark:border-zinc-700">Copy identity code</button>
          <textarea aria-label="Public identity code" readOnly value={identityCode} rows={3} className="w-full break-all rounded-lg border border-slate-200 bg-transparent p-2 font-mono text-xs dark:border-zinc-700"/>
          <p className="break-all font-mono text-xs">Ed25519: {localIdentity.ed25519}</p>
          <p className="break-all font-mono text-xs">Curve25519: {localIdentity.curve25519}</p>
        </details>}
        <p className="text-sm font-medium text-slate-800 dark:text-zinc-200">{active.length} of 10 active registrations</p>
        {!active.length && <p className="rounded-xl border border-dashed border-slate-200 p-4 text-sm text-slate-500 dark:border-zinc-700">No active encryption device registrations.</p>}
        <ul className="space-y-2">
          {active.map(device => <li key={device.deviceId} className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 p-3 dark:border-zinc-700">
            <Smartphone size={21} className="shrink-0 text-slate-400" aria-hidden="true"/>
            <div className="min-w-0 flex-1">
              <p className="break-words text-sm font-semibold text-slate-900 dark:text-white">{device.name}</p>
              <p className="break-all text-xs text-slate-500 dark:text-zinc-400">{device.deviceId} · Registered {new Date(device.createdAt).toLocaleDateString()}</p>
              <p className={comparisons[device.deviceId] === "changed" ? "mt-1 text-xs font-semibold text-rose-700 dark:text-rose-300" : comparisons[device.deviceId] === "matched" ? "mt-1 text-xs text-emerald-700 dark:text-emerald-300" : "mt-1 text-xs text-amber-700 dark:text-amber-300"}>{localIdentity?.deviceId === device.deviceId ? "This browser · registered" : comparisons[device.deviceId] === "changed" ? "Key change detected — do not trust" : comparisons[device.deviceId] === "matched" ? "Keys compared on this browser" : "Unverified"}</p>
            </div>
            {localIdentity && localIdentity.deviceId !== device.deviceId && <div className="flex flex-wrap gap-2">
              {comparisons[device.deviceId] === "matched" || comparisons[device.deviceId] === "changed" ?
                <button type="button" disabled={busy || !!pending || !!comparing || !!forgetting} onClick={() => setForgetting(device)} className="min-h-[44px] rounded-xl border border-slate-200 px-3 text-xs font-semibold dark:border-zinc-700">Remove comparison</button> :
                <button type="button" disabled={busy || !!pending || !!comparing || !!forgetting} onClick={() => { setComparing(device); setPeerCode(""); setConfirmed(false) }} className="min-h-[44px] rounded-xl border border-indigo-200 px-3 text-xs font-semibold text-indigo-700 dark:border-indigo-900 dark:text-indigo-300">Compare identity</button>}
            </div>}
            <button type="button" aria-label={"Revoke encryption device " + device.name} disabled={busy || !!pending || !!comparing || !!forgetting} onClick={() => setPending(device)} className="min-h-[44px] rounded-xl border border-rose-200 px-3 text-xs font-semibold text-rose-700 disabled:opacity-50 dark:border-rose-900 dark:text-rose-300">Revoke</button>
          </li>)}
        </ul>
        {comparing && <form aria-label="Compare public device identity" onSubmit={event => { event.preventDefault(); void compare() }} className="space-y-3 rounded-xl border border-indigo-200 p-4 dark:border-indigo-900">
          <p className="text-sm font-semibold">Compare {comparing.name}</p>
          <p className="text-xs text-slate-500 dark:text-zinc-400">Open Security &amp; Login on that device. Copy its own public identity code directly from that browser. Do not use a code supplied by the directory or received through an unverified ChatPlus message.</p>
          <label htmlFor="peer-identity-code" className="block text-sm font-medium">Other device identity code</label>
          <textarea id="peer-identity-code" required rows={4} maxLength={512} value={peerCode} onChange={event => { setPeerCode(event.target.value); setConfirmed(false) }} disabled={busy} className="w-full rounded-xl border border-slate-300 bg-transparent p-3 font-mono text-xs dark:border-zinc-700"/>
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)}/><span>I obtained this code independently from the other device.</span></label>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy} onClick={() => { setComparing(null); setPeerCode(""); setConfirmed(false) }} className="min-h-[44px] rounded-xl border border-slate-200 px-4 text-sm dark:border-zinc-700">Cancel</button>
            <button type="submit" disabled={busy || !confirmed || !peerCode.trim()} className="min-h-[44px] rounded-xl bg-indigo-600 px-4 text-sm font-semibold text-white disabled:opacity-50">Compare and save</button>
          </div>
        </form>}
        {forgetting && <div role="group" aria-label="Remove local identity comparison" className="space-y-3 rounded-xl border border-amber-200 p-4 dark:border-amber-900">
          <p className="text-sm">Remove the previously compared keys for <strong>{forgetting.name}</strong>? A new independent comparison will be required. Unexpected key changes may indicate impersonation.</p>
          <div className="flex gap-2"><button type="button" disabled={busy} onClick={() => setForgetting(null)} className="min-h-[44px] rounded-xl border px-3 text-sm">Cancel</button><button type="button" disabled={busy} onClick={() => void forget()} className="min-h-[44px] rounded-xl bg-amber-700 px-3 text-sm text-white">Remove saved keys</button></div>
        </div>}
        {pending && <div role="group" aria-label="Confirm encryption device revocation" className="space-y-3 rounded-xl border border-rose-200 p-4 dark:border-rose-900">
          <p className="text-sm">Revoke <strong>{pending.name}</strong>? This removes its active registration, but does not erase keys from that device or activate encryption.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy} onClick={() => setPending(null)} className="min-h-[44px] rounded-xl border border-slate-200 px-4 text-sm dark:border-zinc-700">Cancel</button>
            <button type="button" disabled={busy} onClick={() => void revoke()} className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-rose-700 px-4 text-sm font-medium text-white disabled:opacity-50">{busy && <Loader2 size={15} className="animate-spin" aria-hidden="true"/>}Confirm revocation</button>
          </div>
        </div>}
        {!!revoked.length && <details className="rounded-xl border border-slate-200 p-3 dark:border-zinc-700"><summary className="cursor-pointer text-sm font-medium">Revoked registrations ({revoked.length})</summary><ul className="mt-3 space-y-2">{revoked.map(device => <li key={device.deviceId} className="break-all text-xs text-slate-500 dark:text-zinc-400">{device.name} · {device.deviceId} · Revoked {new Date(device.revokedAt!).toLocaleDateString()}</li>)}</ul></details>}
      </>}
    </section>
  )
}
