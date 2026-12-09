"use client"

import { useCallback, useEffect, useState } from "react"
import { ShieldCheck, Smartphone, Loader2, RefreshCw } from "lucide-react"

type RegisteredDevice = { deviceId: string; name: string; createdAt: number; revokedAt: number | null; trust: "unverified" }

export default function EncryptionDeviceSettings() {
  const [enabled, setEnabled] = useState(false)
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
    setDevices(Array.isArray(data.devices) ? data.devices : [])
    setLoaded(true)
  }, [])
  useEffect(() => {
    void load().catch(() => { setError("Unable to load encryption devices."); setLoaded(true) })
  }, [load])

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
        <p className="text-xs text-slate-500 dark:text-zinc-400">Registered public keys do not establish peer trust. Browser enrollment and identity verification are not available in this release.</p>
        <p className="text-sm font-medium text-slate-800 dark:text-zinc-200">{active.length} of 10 active registrations</p>
        {!active.length && <p className="rounded-xl border border-dashed border-slate-200 p-4 text-sm text-slate-500 dark:border-zinc-700">No active encryption device registrations.</p>}
        <ul className="space-y-2">
          {active.map(device => <li key={device.deviceId} className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 p-3 dark:border-zinc-700">
            <Smartphone size={21} className="shrink-0 text-slate-400" aria-hidden="true"/>
            <div className="min-w-0 flex-1">
              <p className="break-words text-sm font-semibold text-slate-900 dark:text-white">{device.name}</p>
              <p className="break-all text-xs text-slate-500 dark:text-zinc-400">{device.deviceId} · Registered {new Date(device.createdAt).toLocaleDateString()}</p>
              <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">Unverified</p>
            </div>
            <button type="button" aria-label={"Revoke encryption device " + device.name} disabled={busy || !!pending} onClick={() => setPending(device)} className="min-h-[44px] rounded-xl border border-rose-200 px-3 text-xs font-semibold text-rose-700 disabled:opacity-50 dark:border-rose-900 dark:text-rose-300">Revoke</button>
          </li>)}
        </ul>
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
