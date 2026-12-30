"use client"

import { useCallback, useEffect, useState } from "react"
import { KeyRound, ShieldCheck, ShieldAlert, Copy, Loader2, Smartphone } from "lucide-react"
import toast from "react-hot-toast"
import { signOut } from "next-auth/react"
import PasskeySettings from "@/components/security/PasskeySettings"
import EncryptionDeviceSettings from "@/components/security/EncryptionDeviceSettings"
import { QRCodeSVG } from "qrcode.react"

type SecurityStatus = {
  twoFactorEnabled: boolean
  totpEnabledAt: number | null
  recoveryCodesRemaining: number
}

export default function SecurityPage() {
  const [status, setStatus] = useState<SecurityStatus | null>(null)
  const [setup, setSetup] = useState<{ secret: string; otpauthUrl: string; enrollmentId: string } | null>(null)
  const [code, setCode] = useState("")
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/auth/totp", { cache: "no-store" })
      const data = await response.json()
      if (!response.ok) throw new Error(data.message || "Unable to load security settings.")
      setStatus(data)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load security settings.")
    }
  }, [])

  useEffect(() => { void load() }, [load])

  async function perform(action: "setup" | "verify" | "disable") {
    setBusy(true)
    setError("")
    try {
      const response = await fetch("/api/auth/totp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, code, ...(action === "verify" ? { enrollmentId: setup?.enrollmentId } : {}) }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.message || "Security settings could not be updated.")
      if (action === "setup") {
        setSetup({ secret: data.secret, otpauthUrl: data.otpauthUrl, enrollmentId: data.enrollmentId })
        setCode("")
        toast.success("Authenticator setup started.")
      } else if (action === "verify") {
        setRecoveryCodes(data.recoveryCodes || [])
        setSetup(null)
        setCode("")
        setStatus(null)
        toast.success("Two-step verification enabled. Save your recovery codes before signing in again.")
      } else {
        setRecoveryCodes([])
        setSetup(null)
        setCode("")
        toast.success("Two-step verification disabled. Please sign in again.")
        await signOut({ callbackUrl: "/login" })
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Security settings could not be updated.")
    } finally {
      setBusy(false)
    }
  }

  async function copyRecoveryCodes() {
    try {
      await navigator.clipboard.writeText(recoveryCodes.join("\n"))
      toast.success("Recovery codes copied.")
    } catch {
      toast.error("Clipboard access is unavailable. Copy the codes manually.")
    }
  }

  const inputClass = "w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"

  return (
    <main className="mx-auto w-full max-w-4xl p-4 sm:p-6 lg:p-8 space-y-6">
      <header>
        <div className="flex items-center gap-3">
          <div className="rounded-2xl bg-indigo-100 p-3 text-indigo-700 dark:bg-indigo-400/10 dark:text-indigo-300"><ShieldCheck className="h-6 w-6" /></div>
          <div>
            <h1 className="text-2xl font-bold text-slate-900 dark:text-white">Security &amp; Login</h1>
            <p className="mt-1 text-sm text-slate-500 dark:text-zinc-400">Manage your sign-in protection and recovery options.</p>
          </div>
        </div>
      </header>

      {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300">{error}</div>}

      {recoveryCodes.length === 0 && <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex items-start justify-between gap-4">
          <div className="flex gap-3">
            <div className="rounded-xl bg-slate-100 p-2.5 text-slate-700 dark:bg-zinc-800 dark:text-zinc-200"><Smartphone className="h-5 w-5" /></div>
            <div>
              <h2 className="font-semibold text-slate-900 dark:text-white">Authenticator app</h2>
              <p className="mt-1 text-sm text-slate-500 dark:text-zinc-400">Use Microsoft Authenticator, Google Authenticator, or another TOTP-compatible app.</p>
            </div>
          </div>
          {status?.twoFactorEnabled ? <span className="shrink-0 rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700 dark:bg-emerald-400/10 dark:text-emerald-300">Enabled</span> : <span className="shrink-0 rounded-full bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-700 dark:bg-amber-400/10 dark:text-amber-300">Not enabled</span>}
        </div>

        {status?.twoFactorEnabled ? (
          <div className="mt-5 space-y-4">
            <p className="text-sm text-slate-600 dark:text-zinc-300">Two-step verification is active. You&apos;ll need your authenticator code after your primary sign-in method. {status.recoveryCodesRemaining} recovery codes remain.</p>
            <div className="max-w-sm space-y-2">
              <label htmlFor="disable-totp-code" className="block text-sm font-medium text-slate-700 dark:text-zinc-200">Authenticator code or recovery code to disable</label>
              <input id="disable-totp-code" type="text" autoComplete="off" maxLength={19} value={code} onChange={event => setCode(event.target.value.toUpperCase())} placeholder="6-digit or XXXX-XXXX-XXXX-XXXX" className={inputClass} />
              <button type="button" disabled={busy || code.trim().length < 6} onClick={() => perform("disable")} className="rounded-xl border border-red-200 px-4 py-2.5 text-sm font-semibold text-red-700 transition hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-red-900/70 dark:text-red-300 dark:hover:bg-red-950/30">{busy ? "Please wait..." : "Disable two-step verification"}</button>
            </div>
          </div>
        ) : setup ? (
          <div className="mt-5 space-y-4">
            <div className="rounded-xl border border-indigo-200 bg-indigo-50 p-4 text-sm text-indigo-900 dark:border-indigo-900/60 dark:bg-indigo-950/30 dark:text-indigo-200">
              Open Microsoft Authenticator, choose Add account → Other account, then scan the QR code below. Google Authenticator and other compatible apps can also scan it. Use the latest ChatPlus entry and keep the QR code and setup key private.
            </div>
            <div className="flex flex-col items-start gap-4 rounded-xl border border-slate-200 p-4 sm:flex-row sm:items-center dark:border-zinc-700">
              <div className="w-full max-w-[240px] shrink-0 rounded-xl bg-white p-2">
                <QRCodeSVG value={setup.otpauthUrl} size={224} level="M" marginSize={4} bgColor="#ffffff" fgColor="#000000" title="Authenticator setup QR code" className="h-auto w-full" />
              </div>
              <div className="space-y-2">
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white">1. Scan with your authenticator</h3>
                <p className="text-sm text-slate-600 dark:text-zinc-300">Scan this code using the authenticator app on your phone. It contains the same setup key as the manual option below.</p>
                <p className="text-xs text-slate-500 dark:text-zinc-400">This QR code is generated in your browser, without sending your secret to an external QR service.</p>
              </div>
            </div>
            <div className="space-y-2">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Can&apos;t scan? Enter the key manually</h3>
              <label htmlFor="totp-secret" className="block text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-zinc-400">Setup key</label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input id="totp-secret" readOnly value={setup.secret} className={inputClass} />
                <button type="button" onClick={() => navigator.clipboard.writeText(setup.secret).then(() => toast.success("Setup key copied.")).catch(() => toast.error("Unable to copy setup key."))} className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl border border-slate-300 px-4 py-2 text-sm font-medium dark:border-zinc-700"><Copy className="h-4 w-4" />Copy key</button>
              </div>
              <p className="break-all text-xs text-slate-500 dark:text-zinc-400">The setup session expires in 10 minutes. The secret is encrypted before it is stored.</p>
              <a href={setup.otpauthUrl} className="inline-flex rounded-lg border border-indigo-200 px-3 py-2 text-xs font-semibold text-indigo-700 hover:bg-indigo-50 dark:border-indigo-900 dark:text-indigo-300 dark:hover:bg-indigo-950/40">Try opening in an authenticator app</a>
            </div>
            <div className="max-w-sm space-y-2">
              <label htmlFor="verify-totp-code" className="block text-sm font-medium text-slate-700 dark:text-zinc-200">2. Verify authenticator code</label>
              <input id="verify-totp-code" inputMode="numeric" autoComplete="one-time-code" disabled={busy} value={code} onChange={event => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="Enter the 6-digit code" className={inputClass} />
              <button type="button" disabled={busy || code.length !== 6} onClick={() => perform("verify")} className="rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50">{busy ? "Verifying..." : "Verify and enable"}</button>
              <button type="button" disabled={busy} onClick={() => { setSetup(null); setCode(""); setError("") }} className="ml-2 rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-medium dark:border-zinc-700 disabled:opacity-50">Cancel setup</button>
              <p className="text-xs text-slate-500 dark:text-zinc-400">Enable automatic date and time on your phone and use a fresh six-digit code. If you restart setup, scan the new QR code or replace the unverified entry using the new key.</p>
            </div>
          </div>
        ) : (
          <div className="mt-5">
            <p className="mb-4 text-sm text-slate-600 dark:text-zinc-300">Add an authenticator app as your second factor. You&apos;ll receive recovery codes after setup.</p>
            <button type="button" disabled={busy || !status} onClick={() => perform("setup")} className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />} Set up authenticator
            </button>
          </div>
        )}
      </section>}

      {recoveryCodes.length > 0 && (
        <section className="rounded-2xl border border-amber-300 bg-amber-50 p-5 dark:border-amber-900/60 dark:bg-amber-950/20">
          <div className="flex items-center gap-2 font-semibold text-amber-900 dark:text-amber-200"><ShieldAlert className="h-5 w-5" />Save your recovery codes now</div>
          <p className="mt-2 text-sm text-amber-800 dark:text-amber-300">Each code can be used once if you lose access to your authenticator. These codes will not be shown again.</p>
          <div className="my-4 grid grid-cols-2 gap-2 rounded-xl border border-amber-200 bg-white p-4 font-mono text-sm text-slate-800 dark:border-amber-900/50 dark:bg-zinc-950 dark:text-zinc-100 sm:grid-cols-3">
            {recoveryCodes.map(value => <span key={value}>{value}</span>)}
          </div>
          <button type="button" onClick={copyRecoveryCodes} className="inline-flex items-center gap-2 rounded-xl border border-amber-300 px-4 py-2 text-sm font-semibold text-amber-900 dark:border-amber-800 dark:text-amber-200"><Copy className="h-4 w-4" />Copy recovery codes</button>
          <button type="button" onClick={() => signOut({ callbackUrl: "/login" })} className="ml-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white">I saved my codes — sign in again</button>
        </section>
      )}

      <section id="message-encryption" aria-labelledby="message-encryption-title" className="scroll-mt-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
        <h2 id="message-encryption-title" className="font-semibold">Message encryption</h2>
        <p className="mt-2 text-sm text-slate-700 dark:text-slate-300">
          End-to-end encryption is unavailable for regular chats. The server can read messages in these chats.
          Passkeys and two-step verification protect sign-in only. There is no device setting that turns on encryption for these messages.
        </p>
      </section>
      {recoveryCodes.length === 0 && <><PasskeySettings /><EncryptionDeviceSettings /></>}

      <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
        <h2 className="font-semibold text-slate-900 dark:text-white">Passwordless sign-in</h2>
        <p className="mt-1 text-sm text-slate-500 dark:text-zinc-400">Email OTP sign-in is available on the login screen. It can be combined with authenticator verification when two-step verification is enabled.</p>
        <p className="mt-3 text-xs text-slate-400">For security changes, sign in again if your current session is older than 10 minutes.</p>
      </section>
    </main>
  )
}
