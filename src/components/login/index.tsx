"use client"

import { startAuthentication } from "@simplewebauthn/browser"
import { googleIcon } from "@/images"
import { AlertCircle, Eye, EyeOff, Loader2, Lock, Mail, MessageCircleCode, ShieldCheck, KeyRound } from "lucide-react"
import { getSession, signIn, useSession } from "next-auth/react"
import Image from "next/image"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { FC, FormEvent, useEffect, useState } from "react"
import toast from "react-hot-toast"

interface LoginProps {}

const Login: FC<LoginProps> = () => {
  const searchParams = useSearchParams()
  const { update, status, data: activeSession } = useSession()
  const [passkeysEnabled, setPasskeysEnabled] = useState(false)
  useEffect(() => {
    if (!window.PublicKeyCredential) return
    let active = true
    fetch("/api/auth/passkeys/login", { cache: "no-store" }).then(r => r.json()).then(data => {
      if (active) setPasskeysEnabled(data.enabled === true)
    }).catch(() => {})
    return () => { active = false }
  }, [])
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [showPassword, setShowPassword] = useState(false)
  const [loginMode, setLoginMode] = useState<"password" | "emailOtp">("password")
  const [otp, setOtp] = useState("")
  const [challengeToken, setChallengeToken] = useState("")
  const [emailOtpSent, setEmailOtpSent] = useState(false)
  const [mfaMode, setMfaMode] = useState(false)
  const [mfaCode, setMfaCode] = useState("")
  const [factorMethod, setFactorMethod] = useState<"authenticator" | "recovery">("authenticator")
  const [isCredentialsLoading, setIsCredentialsLoading] = useState(false)
  const [isGoogleLoading, setIsGoogleLoading] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  useEffect(() => {
    const resetTransientAuthState = () => {
      setIsGoogleLoading(false)
      setIsCredentialsLoading(false)
    }
    window.addEventListener("pageshow", resetTransientAuthState)
    window.addEventListener("popstate", resetTransientAuthState)
    return () => {
      window.removeEventListener("pageshow", resetTransientAuthState)
      window.removeEventListener("popstate", resetTransientAuthState)
    }
  }, [])

  useEffect(() => {
    const error = searchParams.get("error")
    if (error) setErrorMessage("We couldn't complete sign-in. Check your details and try again.")
  }, [searchParams])

  useEffect(() => {
    if (status === "authenticated" && activeSession?.user?.mfaPending) {
      setMfaMode(true)
    }
  }, [status, activeSession?.user?.mfaPending])

  async function continueAfterPrimarySignIn() {
    const session = await getSession()
    if (session?.user?.mfaPending) {
      setMfaMode(true)
      setMfaCode("")
      setFactorMethod("authenticator")
      setErrorMessage(null)
      return
    }
    if (session?.user?.id) {
      toast.success("Welcome back!")
      window.location.href = "/dashboard"
      return
    }
    setErrorMessage("Sign-in could not be completed. Please try again.")
  }

  async function handleCredentialsLogin(event: FormEvent) {
    event.preventDefault()
    setErrorMessage(null)
    if (!email.trim()) {
      setErrorMessage("Enter your email address.")
      return
    }
    if (loginMode === "password" && !password) {
      setErrorMessage("Enter your password.")
      return
    }
    if (loginMode === "emailOtp" && (!emailOtpSent || !/^\d{6}$/.test(otp))) {
      setErrorMessage("Request and enter the 6-digit email code first.")
      return
    }

    setIsCredentialsLoading(true)
    try {
      const result = loginMode === "password"
        ? await signIn("credentials", { email: email.trim().toLowerCase(), password, redirect: false })
        : await signIn("credentials", { email: email.trim().toLowerCase(), loginMethod: "email_otp", otp, challengeToken, redirect: false })

      if (!result || result.error) {
        setErrorMessage("Invalid sign-in details or expired verification code. Please try again.")
        setIsCredentialsLoading(false)
        return
      }
      await continueAfterPrimarySignIn()
    } catch (error) {
      console.error("Credentials login error:", error instanceof Error ? error.name : "UnknownError")
      setErrorMessage("An unexpected error occurred. Please try again.")
      toast.error("Something went wrong. Please try again.")
    } finally {
      setIsCredentialsLoading(false)
    }
  }

  async function sendEmailOtp() {
    setErrorMessage(null)
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setErrorMessage("Enter a valid email address first.")
      return
    }
    setIsCredentialsLoading(true)
    try {
      const response = await fetch("/api/auth/email-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim().toLowerCase() }),
      })
      const data = await response.json()
      if (!response.ok || !/^[a-f0-9]{64}$/.test(data.challengeToken || "")) {
        throw new Error(data.message || "Unable to request a sign-in code.")
      }
      setChallengeToken(data.challengeToken)
      setOtp("")
      setEmailOtpSent(true)
      toast.success("If your account matches, a sign-in code is on its way.")
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Unable to request a sign-in code.")
    } finally {
      setIsCredentialsLoading(false)
    }
  }

  async function verifySecondFactor(event: FormEvent) {
    event.preventDefault()
    setErrorMessage(null)
    if (factorMethod === "authenticator" ? !/^\d{6}$/.test(mfaCode) : !/^[a-f0-9]{16}$/i.test(mfaCode.replace(/-/g, ""))) {
      setErrorMessage("Enter your authenticator code or a recovery code.")
      return
    }
    setIsCredentialsLoading(true)
    try {
      const session = await update({ mfaCode: mfaCode.trim() })
      if (session?.user?.id && !session.user.mfaPending) {
        toast.success("Two-step verification complete.")
        window.location.href = "/dashboard"
        return
      }
      setErrorMessage("That code could not be verified. Check it or use an unused recovery code.")
    } catch {
      setErrorMessage("Unable to verify the code. Please try again.")
    } finally {
      setIsCredentialsLoading(false)
    }
  }

  async function loginWithPasskey() {
    setErrorMessage(null)
    setIsCredentialsLoading(true)
    try {
      const request = async (payload: object) => {
        const result = await fetch("/api/auth/passkeys/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) })
        if (!result.ok) throw new Error("Passkey sign-in failed")
        return result.json()
      }
      const { options, challengeId } = await request({ action: "options" })
      const response = await startAuthentication({ optionsJSON: options })
      const { ticket } = await request({ action: "verify", challengeId, response })
      const result = await signIn("credentials", { loginMethod: "passkey", passkeyTicket: ticket, redirect: false })
      if (!result || result.error) throw new Error("Passkey sign-in failed")
      await continueAfterPrimarySignIn()
    } catch {
      setErrorMessage("Passkey sign-in was cancelled or could not be completed. Try again or use another sign-in method.")
    } finally {
      setIsCredentialsLoading(false)
    }
  }

  async function loginWithGoogle() {
    setErrorMessage(null)
    setIsGoogleLoading(true)
    try {
      await signIn("google", { callbackUrl: "/dashboard" })
    } catch {
      toast.error("Something went wrong with Google sign in")
      setIsGoogleLoading(false)
    }
  }

  const inputClass = "w-full px-3.5 py-2.5 bg-slate-950/60 border border-slate-800 rounded-xl text-slate-100 placeholder-slate-500 text-sm focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition"

  return (
    <main className="relative min-h-screen w-full flex items-center justify-center p-4 bg-slate-950 overflow-hidden selection:bg-indigo-500/30 selection:text-indigo-200">
      <div className="absolute top-1/4 -left-32 w-96 h-96 bg-indigo-600/20 rounded-full blur-[128px] pointer-events-none" />
      <div className="absolute bottom-1/4 -right-32 w-96 h-96 bg-violet-600/20 rounded-full blur-[128px] pointer-events-none" />
      <div className="absolute -top-24 right-1/4 w-80 h-80 bg-sky-500/10 rounded-full blur-[100px] pointer-events-none" />
      <div className="absolute inset-0 opacity-[0.03] pointer-events-none" style={{ backgroundImage: "radial-gradient(circle at 1px 1px, white 1px, transparent 0)", backgroundSize: "32px 32px" }} />

      <div className="relative w-full max-w-md">
        <div className="absolute -inset-0.5 bg-gradient-to-r from-indigo-500 to-violet-600 rounded-3xl blur-xl opacity-20" />
        <div className="relative bg-slate-900/70 border border-slate-800/80 backdrop-blur-2xl rounded-2xl shadow-2xl p-6 sm:p-8 space-y-6">
          <div className="flex flex-col items-center text-center space-y-3">
            <div className="flex items-center justify-center h-14 w-14 rounded-2xl bg-gradient-to-tr from-indigo-600 to-violet-500 shadow-lg shadow-indigo-500/25 ring-1 ring-white/20">
              {mfaMode ? <KeyRound className="h-7 w-7 text-white" /> : <MessageCircleCode className="h-7 w-7 text-white" />}
            </div>
            <div>
              <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight bg-gradient-to-r from-white via-slate-100 to-indigo-200 bg-clip-text text-transparent">
                {mfaMode ? "Verify it's you" : "Welcome to Chat+"}
              </h1>
              <p className="text-sm text-slate-400 mt-1">
                {mfaMode ? "Enter your authenticator code to finish signing in." : "Secure, instant, real-time messaging"}
              </p>
            </div>
          </div>

          <div className="flex items-center justify-center gap-2 py-1.5 px-3 rounded-full bg-indigo-950/40 border border-indigo-800/40 text-indigo-300 text-xs font-medium w-fit mx-auto">
            <ShieldCheck className="w-3.5 h-3.5 text-indigo-400" />
            <span>Protected sign-in</span>
          </div>

          {errorMessage && (
            <div role="alert" className="flex items-start gap-2.5 p-3 rounded-xl bg-red-950/40 border border-red-800/50 text-red-200 text-xs">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span>{errorMessage}</span>
            </div>
          )}

          {mfaMode ? (
            <form onSubmit={verifySecondFactor} className="space-y-4">
              <div className="grid grid-cols-2 gap-2">
                {(["authenticator", "recovery"] as const).map(method => (
                  <button key={method} type="button" disabled={isCredentialsLoading} aria-pressed={factorMethod === method} onClick={() => { setFactorMethod(method); setMfaCode(""); setErrorMessage(null) }} className={`rounded-lg border px-3 py-2 text-xs font-medium ${factorMethod === method ? "border-indigo-400 bg-indigo-500/20 text-indigo-200" : "border-slate-700 text-slate-400"}`}>
                    {method === "authenticator" ? "Authenticator app" : "Recovery code"}
                  </button>
                ))}
              </div>
              <label htmlFor="mfa-code" className="block text-xs font-medium text-slate-300">{factorMethod === "authenticator" ? "Authenticator code" : "Recovery code"}</label>
              <input id="mfa-code" required disabled={isCredentialsLoading} value={mfaCode} onChange={event => setMfaCode(factorMethod === "authenticator" ? event.target.value.replace(/\D/g, "").slice(0, 6) : event.target.value.toUpperCase().replace(/[^A-F0-9-]/g, "").slice(0, 19))} inputMode={factorMethod === "authenticator" ? "numeric" : "text"} autoComplete="one-time-code" maxLength={factorMethod === "authenticator" ? 6 : 19} placeholder={factorMethod === "authenticator" ? "123456" : "XXXX-XXXX-XXXX-XXXX"} className={inputClass} />
              <button type="submit" disabled={isCredentialsLoading} className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl text-sm font-semibold text-white bg-gradient-to-r from-indigo-600 via-indigo-500 to-violet-600 disabled:opacity-60">
                {isCredentialsLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
                Verify and continue
              </button>
            </form>
          ) : (
            <>
              <div className="flex rounded-xl bg-slate-950/70 border border-slate-800 p-1 gap-1">
                <button type="button" onClick={() => { setLoginMode("password"); setErrorMessage(null) }} className={`flex-1 rounded-lg py-2 text-xs font-semibold transition ${loginMode === "password" ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white"}`}>Password</button>
                <button type="button" onClick={() => { setLoginMode("emailOtp"); setErrorMessage(null) }} className={`flex-1 rounded-lg py-2 text-xs font-semibold transition ${loginMode === "emailOtp" ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white"}`}>Email OTP</button>
              </div>

              <form onSubmit={handleCredentialsLogin} className="space-y-4">
                <div className="space-y-1.5">
                  <label htmlFor="login-email" className="block text-xs font-medium text-slate-300">Email Address</label>
                  <div className="relative">
                    <Mail className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                    <input id="login-email" type="email" required autoComplete="email" value={email} onChange={event => { setEmail(event.target.value); setEmailOtpSent(false); setChallengeToken("") }} placeholder="name@example.com" className={`${inputClass} pl-10`} />
                  </div>
                </div>

                {loginMode === "password" ? (
                  <div className="space-y-1.5">
                    <div className="flex justify-between items-center">
                      <label htmlFor="login-password" className="block text-xs font-medium text-slate-300">Password</label>
                      <Link href="/forgot-password" className="text-xs font-medium text-indigo-300 hover:text-indigo-200">Forgot password?</Link>
                    </div>
                    <div className="relative">
                      <Lock className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                      <input id="login-password" type={showPassword ? "text" : "password"} required autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} placeholder="Enter your password" className={`${inputClass} pl-10 pr-10`} />
                      <button type="button" onClick={() => setShowPassword(!showPassword)} className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-400" aria-label={showPassword ? "Hide password" : "Show password"}>
                        {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {emailOtpSent && (
                      <div className="space-y-1.5">
                        <label htmlFor="login-otp" className="block text-xs font-medium text-slate-300">6-digit email code</label>
                        <input id="login-otp" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={otp} onChange={event => setOtp(event.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="Enter verification code" className={inputClass} />
                      </div>
                    )}
                    <button type="button" onClick={sendEmailOtp} disabled={isCredentialsLoading} className="w-full rounded-xl border border-indigo-500/40 bg-indigo-500/10 py-2.5 text-sm font-semibold text-indigo-200 hover:bg-indigo-500/20 disabled:opacity-60">
                      {isCredentialsLoading ? "Sending..." : emailOtpSent ? "Resend sign-in code" : "Send sign-in code"}
                    </button>
                    <p className="text-xs text-slate-500">The code expires in 10 minutes. Request limits apply.</p>
                  </div>
                )}

                <button type="submit" disabled={isCredentialsLoading || (loginMode === "emailOtp" && !emailOtpSent)} className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl text-sm font-semibold text-white bg-gradient-to-r from-indigo-600 via-indigo-500 to-violet-600 hover:from-indigo-500 hover:to-violet-500 disabled:opacity-60">
                  {isCredentialsLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <span>{loginMode === "password" ? "Sign In with Password" : "Verify email and sign in"}</span>}
                </button>
              </form>

              <div className="relative flex items-center justify-center">
                <div className="absolute inset-0 flex items-center"><div className="w-full border-t border-slate-800" /></div>
                <span className="relative px-3 bg-slate-900/90 text-slate-400 text-xs uppercase tracking-wider font-medium">Or continue with</span>
              </div>

              {passkeysEnabled && <button type="button" onClick={loginWithPasskey} disabled={isCredentialsLoading || isGoogleLoading} className="w-full flex items-center justify-center gap-3 py-2.5 px-4 rounded-xl text-sm font-medium text-slate-200 bg-slate-950/70 hover:bg-slate-800/80 border border-slate-800 disabled:opacity-60">
                <KeyRound className="h-4 w-4" /> Sign in with a passkey
              </button>}
              <button type="button" onClick={loginWithGoogle} disabled={isGoogleLoading || isCredentialsLoading} className="w-full flex items-center justify-center gap-3 py-2.5 px-4 rounded-xl text-sm font-medium text-slate-200 bg-slate-950/70 hover:bg-slate-800/80 border border-slate-800 disabled:opacity-60">
                {isGoogleLoading ? <Loader2 className="h-4 w-4 animate-spin text-indigo-400" /> : <Image src={googleIcon} alt="Google logo" width={18} height={18} />}
                <span>Sign In with Google</span>
              </button>

              <div className="text-center pt-1">
                <p className="text-xs text-slate-400">Don&apos;t have an account? <Link href="/signup" className="font-semibold text-indigo-400 hover:text-indigo-300 underline underline-offset-4">Create an account</Link></p>
              </div>
            </>
          )}
        </div>
      </div>
    </main>
  )
}

export default Login
