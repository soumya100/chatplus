"use client"

import { useCallback, useEffect, useState } from "react"
import { Copy, Loader2, ShieldCheck, ShieldOff } from "lucide-react"

type Status = { enabled: boolean; configuredAt: number | null }

export default function AuthenticatorSettings() {
  const [status, setStatus] = useState<Status>({ enabled: false, configuredAt: null })
  const [password, setPassword] = useState("")
  const [code, setCode] = useState("")
  const [secret, setSecret] = useState("")
  const [challenge, setChallenge] = useState("")
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")

  const refreshStatus = useCallback(async () => {
    const response = await fetch("/api/auth/totp/status", { cache: "no-store" })
    if (!response.ok) throw new Error("Unable to load your security settings.")
    setStatus(await response.json())
  }, [])

  useEffect(() => {
    refreshStatus().catch(() => setError("Unable to load authenticator settings. Refresh the page to try again."))
  }, [refreshStatus])

  async function startEnrollment() {
    setBusy(true); setError(""); setMessage("")
    try {
      const response = await fetch("/api/auth/totp/enroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.message || "Unable to start authenticator setup.")
      setSecret(data.secret)
      setChallenge(data.challenge)
      setCode("")
      setMessage("Setup key created. Add it to your authenticator app, then verify the six-digit code.")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to start authenticator setup.")
    } finally { setBusy(false) }
  }

  async function verifyEnrollment() {
    setBusy(true); setError(""); setMessage("")
    try {
      const response = await fetch("/api/auth/totp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, challenge }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.message || "Unable to verify authenticator.")
      setSecret(""); setChallenge(""); setPassword(""); setCode("")
      setRecoveryCodes(Array.isArray(data.recoveryCodes) ? data.recoveryCodes : [])
      setStatus({ enabled: true, configuredAt: Date.now() })
      setMessage("Two-step verification is enabled. Existing sessions have been revoked; sign in again after saving your recovery codes.")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to verify authenticator.")
    } finally { setBusy(false) }
  }

  async function disableAuthenticator() {
    setBusy(true); setError(""); setMessage("")
    try {
      const response = await fetch("/api/auth/totp/disable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password, code }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.message || "Unable to disable authenticator.")
      setPassword(""); setCode(""); setRecoveryCodes([])
      setStatus({ enabled: false, configuredAt: null })
      setMessage("Authenticator verification has been disabled. Sign in again to create a fresh session.")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to disable authenticator.")
    } finally { setBusy(false) }
  }

  async function copySecret() {
    try {
      await navigator.clipboard.writeText(secret)
      setMessage("Setup key copied. Keep it private and delete it from your clipboard after use.")
    } catch {
      setError("Clipboard access is unavailable. Select and copy the setup key manually.")
    }
  }

  return (
    <section className="mx-auto w-full max-w-2xl space-y-6">
      <header className="space-y-2">
        <div className="flex items-center gap-3">
          <div className="rounded-xl bg-indigo-500/10 p-3 text-indigo-400"><ShieldCheck className="h-6 w-6" /></div>
          <div>
            <h1 className="text-2xl font-bold text-slate-100">Authenticator app</h1>
            <p className="text-sm text-slate-400">Add a second verification step to password sign-ins.</p>
          </div>
        </div>
      </header>

      <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 sm:p-6 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="font-semibold text-slate-100">Two-step verification</h2>
            <p className="mt-1 text-sm text-slate-400">Compatible with Microsoft Authenticator and other TOTP apps.</p>
          </div>
          <span className={status.enabled ? "rounded-full bg-emerald-500/10 px-3 py-1 text-xs font-semibold text-emerald-300" : "rounded-full bg-slate-800 px-3 py-1 text-xs font-semibold text-slate-300"}>
            {status.enabled ? "Enabled" : "Disabled"}
          </span>
        </div>

        {error && <p role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">{error}</p>}
        {message && <p role="status" className="rounded-lg border border-indigo-500/30 bg-indigo-500/10 p-3 text-sm text-indigo-200">{message}</p>}

        {!status.enabled && !secret && (
          <div className="space-y-3 border-t border-slate-800 pt-4">
            <label htmlFor="totp-current-password" className="block text-sm font-medium text-slate-300">Confirm your current password</label>
            <input id="totp-current-password" type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-indigo-500" />
            <button type="button" onClick={startEnrollment} disabled={busy || !password} className="inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50">
              {busy && <Loader2 className="h-4 w-4 animate-spin" />} Set up authenticator
            </button>
          </div>
        )}

        {!status.enabled && secret && (
          <div className="space-y-4 border-t border-slate-800 pt-4">
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-100">
              This setup key is displayed only during enrollment. Do not share it with anyone.
            </div>
            <ol className="list-decimal space-y-2 pl-5 text-sm text-slate-300">
              <li>Open Microsoft Authenticator and choose to add an account.</li>
              <li>Select the option to enter a setup key manually (Other account).</li>
              <li>Enter the key below and choose a time-based one-time password.</li>
              <li>Enter the current six-digit code here to finish setup.</li>
            </ol>
            <div className="flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-950 p-3">
              <code className="min-w-0 flex-1 break-all text-sm tracking-wider text-indigo-200">{secret}</code>
              <button type="button" onClick={copySecret} aria-label="Copy setup key" className="rounded-lg p-2 text-slate-300 hover:bg-slate-800"><Copy className="h-4 w-4" /></button>
            </div>
            <label htmlFor="totp-setup-code" className="block text-sm font-medium text-slate-300">Authenticator code</label>
            <input id="totp-setup-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={event => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="000000" className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-center text-lg tracking-[0.5em] text-slate-100 outline-none focus:border-indigo-500" />
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={verifyEnrollment} disabled={busy || code.length !== 6} className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50">{busy && <Loader2 className="h-4 w-4 animate-spin" />} Verify and enable</button>
              <button type="button" onClick={() => { setSecret(""); setChallenge(""); setCode(""); setPassword("") }} disabled={busy} className="rounded-xl border border-slate-700 px-4 py-2.5 text-sm text-slate-300 hover:bg-slate-800">Cancel setup</button>
            </div>
          </div>
        )}

        {status.enabled && (
          <div className="space-y-3 border-t border-slate-800 pt-4">
            <p className="text-sm text-slate-400">Your authenticator is active. Password sign-ins require both your password and a current authenticator code. Google sign-in is blocked while this method is enabled.</p>
            <label htmlFor="totp-disable-password" className="block text-sm font-medium text-slate-300">Current password</label>
            <input id="totp-disable-password" type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-indigo-500" />
            <label htmlFor="totp-disable-code" className="block text-sm font-medium text-slate-300">Authenticator or recovery code</label>
            <input id="totp-disable-code" inputMode="text" autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} maxLength={19} value={code} onChange={event => setCode(event.target.value.toUpperCase().replace(/[^A-F0-9-]/g, "").slice(0, 19))} placeholder="000000 or XXXX-XXXX-XXXX-XXXX" className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-center text-lg tracking-wider text-slate-100 outline-none focus:border-indigo-500" />
            <button type="button" onClick={disableAuthenticator} disabled={busy || !password || (!/^\d{6}$/.test(code) && !/^[a-f0-9]{4}(?:-[a-f0-9]{4}){3}$/i.test(code))} className="inline-flex items-center gap-2 rounded-xl border border-red-500/40 px-4 py-2.5 text-sm font-semibold text-red-200 hover:bg-red-500/10 disabled:opacity-50">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldOff className="h-4 w-4" />} Disable authenticator
            </button>
          </div>
        )}
      </div>
      {recoveryCodes.length > 0 && (
        <div className="space-y-3 rounded-2xl border border-amber-500/30 bg-amber-500/5 p-5">
          <div>
            <h2 className="font-semibold text-amber-100">Save your recovery codes</h2>
            <p className="mt-1 text-sm text-amber-200/80">Each code works once. These codes are shown only now. Store them somewhere private and separate from your phone.</p>
          </div>
          <div className="grid grid-cols-2 gap-2 rounded-xl bg-slate-950 p-3 sm:grid-cols-2">
            {recoveryCodes.map(value => <code key={value} className="text-center text-sm tracking-wider text-slate-100">{value}</code>)}
          </div>
          <button type="button" onClick={() => navigator.clipboard.writeText(recoveryCodes.join("\n")).then(() => setMessage("Recovery codes copied. Store them securely."), () => setError("Unable to copy recovery codes; select them manually."))} className="inline-flex items-center gap-2 rounded-xl border border-amber-500/40 px-4 py-2 text-sm font-semibold text-amber-100 hover:bg-amber-500/10">
            <Copy className="h-4 w-4" /> Copy recovery codes
          </button>
        </div>
      )}
      <p className="text-xs leading-5 text-slate-500">Keep your phone clock set automatically. Authenticator codes refresh every 30 seconds. Recovery codes are single-use and can each replace one authenticator code during login.</p>
    </section>
  )
}
