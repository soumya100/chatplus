"use client"

import { googleIcon } from '@/images'
import { AlertCircle, Eye, EyeOff, Loader2, Lock, Mail, MessageCircleCode, ShieldCheck } from 'lucide-react'
import { signIn } from 'next-auth/react'
import Image from 'next/image'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { FC, FormEvent, useEffect, useState } from 'react'
import toast from 'react-hot-toast'

interface LoginProps {}

const Login: FC<LoginProps> = () => {
    const router = useRouter()
    const searchParams = useSearchParams()

    const [email, setEmail] = useState('')
    const [password, setPassword] = useState('')
    const [totpCode, setTotpCode] = useState('')
    const [recoveryCode, setRecoveryCode] = useState('')
    const [showPassword, setShowPassword] = useState(false)
    const [isCredentialsLoading, setIsCredentialsLoading] = useState(false)
    const [isGoogleLoading, setIsGoogleLoading] = useState(false)
    const [errorMessage, setErrorMessage] = useState<string | null>(null)
    const [emailOtpChallenge, setEmailOtpChallenge] = useState("")
    const [emailOtpCode, setEmailOtpCode] = useState("")
    const [emailOtpTicket, setEmailOtpTicket] = useState("")
    const [emailOtpTotpCode, setEmailOtpTotpCode] = useState("")
    const [emailOtpRecoveryCode, setEmailOtpRecoveryCode] = useState("")
    const [emailOtpMessage, setEmailOtpMessage] = useState("")
    const [isEmailOtpLoading, setIsEmailOtpLoading] = useState(false)

    useEffect(() => {
        // OAuth redirects can leave this document in the browser back-forward cache.
        // Reset transient loading state whenever the login page is restored.
        const resetTransientAuthState = () => {
            setIsGoogleLoading(false)
            setIsCredentialsLoading(false)
        }
        window.addEventListener('pageshow', resetTransientAuthState)
        window.addEventListener('popstate', resetTransientAuthState)
        return () => {
            window.removeEventListener('pageshow', resetTransientAuthState)
            window.removeEventListener('popstate', resetTransientAuthState)
        }
    }, [])

    useEffect(() => {
        const error = searchParams.get('error')
        if (error) {
            if (error === 'CredentialsSignin') {
                setErrorMessage('Invalid email or password. Please try again.')
            } else {
                setErrorMessage(`Authentication error: ${error}. Please try again.`)
            }
        }
    }, [searchParams])

    async function handleCredentialsLogin(e: FormEvent) {
        e.preventDefault()
        setErrorMessage(null)

        if (!email.trim() || !password) {
            setErrorMessage('Please enter both email and password.')
            return
        }

        setIsCredentialsLoading(true)
        try {
            const result = await signIn('credentials', {
                email: email.trim().toLowerCase(),
                password,
                totpCode: totpCode.trim(),
                recoveryCode: recoveryCode.trim(),
                redirect: false
            })

            if (!result) {
                setErrorMessage('Unable to connect to authentication server.')
                setIsCredentialsLoading(false)
                return
            }

            if (result.error) {
                setErrorMessage(result.error)
                toast.error(result.error)
                setIsCredentialsLoading(false)
                return
            }

            toast.success('Welcome back!')
            window.location.href = '/dashboard'
        } catch (error) {
            console.error('Credentials login error:', error)
            setErrorMessage('An unexpected error occurred. Please try again.')
            toast.error('Something went wrong. Please try again.')
            setIsCredentialsLoading(false)
        }
    }

    async function requestEmailLoginCode() {
        setErrorMessage(null)
        setEmailOtpMessage("")
        setIsEmailOtpLoading(true)
        try {
            const response = await fetch("/api/auth/login-otp", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ email: email.trim().toLowerCase() })
            })
            const data = await response.json()
            if (!response.ok) throw new Error(data.message || "Unable to request a sign-in code.")
            setEmailOtpChallenge(data.challengeToken || "")
            setEmailOtpCode("")
            setEmailOtpTicket("")
            setEmailOtpMessage(data.message || "If an account matches that email, a sign-in code will arrive shortly.")
        } catch (cause) {
            setErrorMessage(cause instanceof Error ? cause.message : "Unable to request a sign-in code.")
        } finally {
            setIsEmailOtpLoading(false)
        }
    }

    async function completeEmailOtpLogin() {
        setErrorMessage(null)
        setIsEmailOtpLoading(true)
        try {
            let loginTicket = emailOtpTicket
            if (!loginTicket) {
                const response = await fetch("/api/auth/login-otp/verify", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        email: email.trim().toLowerCase(),
                        code: emailOtpCode.trim(),
                        challengeToken: emailOtpChallenge
                    })
                })
                const data = await response.json()
                if (!response.ok) throw new Error(data.message || "Unable to verify the email code.")
                loginTicket = data.loginTicket
                setEmailOtpTicket(loginTicket)
            }

            const result = await signIn("email-otp", {
                email: email.trim().toLowerCase(),
                loginTicket,
                totpCode: emailOtpTotpCode.trim(),
                recoveryCode: emailOtpRecoveryCode.trim(),
                redirect: false
            })
            if (!result || result.error) throw new Error("Unable to complete sign-in. Check your authenticator or recovery code and try again.")
            toast.success("Welcome back!")
            window.location.href = "/dashboard"
        } catch (cause) {
            const message = cause instanceof Error ? cause.message : "Unable to complete email sign-in."
            setErrorMessage(message)
            toast.error(message)
        } finally {
            setIsEmailOtpLoading(false)
        }
    }

    async function loginWithGoogle() {
        setErrorMessage(null)
        setIsGoogleLoading(true)
        try {
            await signIn('google', { callbackUrl: '/dashboard' })
        } catch (error) {
            console.error('Google sign in error:', error)
            toast.error('Something went wrong with Google sign in')
            setIsGoogleLoading(false)
        }
    }

    return (
        <main className="relative min-h-screen w-full flex items-center justify-center p-4 bg-slate-950 overflow-hidden selection:bg-indigo-500/30 selection:text-indigo-200">
            {/* Ambient Aurora Glow Background */}
            <div className="absolute top-1/4 -left-32 w-96 h-96 bg-indigo-600/20 rounded-full blur-[128px] pointer-events-none" />
            <div className="absolute bottom-1/4 -right-32 w-96 h-96 bg-violet-600/20 rounded-full blur-[128px] pointer-events-none" />
            <div className="absolute -top-24 right-1/4 w-80 h-80 bg-sky-500/10 rounded-full blur-[100px] pointer-events-none" />

            {/* Subtle Grid Pattern Overlay */}
            <div 
                className="absolute inset-0 opacity-[0.03] pointer-events-none"
                style={{
                    backgroundImage: `radial-gradient(circle at 1px 1px, white 1px, transparent 0)`,
                    backgroundSize: '32px 32px'
                }}
            />

            {/* Main Auth Container */}
            <div className="relative w-full max-w-md">
                {/* Glow ring surrounding card */}
                <div className="absolute -inset-0.5 bg-gradient-to-r from-indigo-500 to-violet-600 rounded-3xl blur-xl opacity-20 transition duration-1000 group-hover:opacity-30" />

                <div className="relative bg-slate-900/70 border border-slate-800/80 backdrop-blur-2xl rounded-2xl shadow-2xl p-6 sm:p-8 space-y-6">
                    {/* Header with App Branding */}
                    <div className="flex flex-col items-center text-center space-y-3">
                        <div className="flex items-center justify-center h-14 w-14 rounded-2xl bg-gradient-to-tr from-indigo-600 to-violet-500 shadow-lg shadow-indigo-500/25 ring-1 ring-white/20">
                            <MessageCircleCode className="h-7 w-7 text-white" />
                        </div>
                        <div>
                            <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight bg-gradient-to-r from-white via-slate-100 to-indigo-200 bg-clip-text text-transparent">
                                Welcome to Chat+
                            </h1>
                            <p className="text-sm text-slate-400 mt-1">
                                Secure, instant, real-time messaging
                            </p>
                        </div>
                    </div>

                    {/* VAPT Security Verified Pill */}
                    <div className="flex items-center justify-center gap-2 py-1.5 px-3 rounded-full bg-indigo-950/40 border border-indigo-800/40 text-indigo-300 text-xs font-medium w-fit mx-auto">
                        <ShieldCheck className="w-3.5 h-3.5 text-indigo-400" />
                        <span>VAPT Hardened &bull; End-to-End Secure</span>
                    </div>

                    {/* Error Banner */}
                    {errorMessage && (
                        <div role="alert" className="flex items-start gap-2.5 p-3 rounded-xl bg-red-950/40 border border-red-800/50 text-red-200 text-xs animate-in fade-in duration-200">
                            <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                            <span>{errorMessage}</span>
                        </div>
                    )}

                    <div className="flex justify-end -mb-2"><Link href="/forgot-password" className="text-xs font-medium text-indigo-300 transition hover:text-indigo-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400">Forgot password?</Link></div>

                    {/* Credentials Login Form */}
                    <form onSubmit={handleCredentialsLogin} className="space-y-4">
                        <div className="space-y-1.5">
                            <label htmlFor="login-email" className="block text-xs font-medium text-slate-300">
                                Email Address
                            </label>
                            <div className="relative">
                                <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400">
                                    <Mail className="h-4 w-4" />
                                </div>
                                <input
                                    id="login-email"
                                    type="email"
                                    required
                                    autoComplete="email"
                                    value={email}
                                    onChange={(e) => setEmail(e.target.value)}
                                    placeholder="name@example.com"
                                    className="w-full pl-10 pr-3.5 py-2.5 bg-slate-950/60 border border-slate-800 rounded-xl text-slate-100 placeholder-slate-500 text-sm focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition duration-150"
                                />
                            </div>
                        </div>

                        <div className="space-y-1.5">
                            <div className="flex items-center justify-between">
                                <label htmlFor="login-password" className="block text-xs font-medium text-slate-300">
                                    Password
                                </label>
                            </div>
                            <div className="relative">
                                <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400">
                                    <Lock className="h-4 w-4" />
                                </div>
                                <input
                                    id="login-password"
                                    type={showPassword ? 'text' : 'password'}
                                    required
                                    autoComplete="current-password"
                                    value={password}
                                    onChange={(e) => setPassword(e.target.value)}
                                    placeholder="Enter your password"
                                    className="w-full pl-10 pr-10 py-2.5 bg-slate-950/60 border border-slate-800 rounded-xl text-slate-100 placeholder-slate-500 text-sm focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition duration-150"
                                />
                                <button
                                    type="button"
                                    onClick={() => setShowPassword(!showPassword)}
                                    className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-400 hover:text-slate-200 transition"
                                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                                >
                                    {showPassword ? (
                                        <EyeOff className="h-4 w-4" />
                                    ) : (
                                        <Eye className="h-4 w-4" />
                                    )}
                                </button>
                            </div>
                        </div>

                        <div className="space-y-1.5">
                            <label htmlFor="login-totp" className="block text-xs font-medium text-slate-300">
                                Authenticator code <span className="text-slate-500">(if enabled)</span>
                            </label>
                            <input
                                id="login-totp"
                                type="text"
                                inputMode="numeric"
                                autoComplete="one-time-code"
                                pattern="[0-9]{6}"
                                maxLength={6}
                                value={totpCode}
                                onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                                placeholder="Enter 6-digit code"
                                aria-describedby="login-totp-help"
                                className="w-full px-3.5 py-2.5 bg-slate-950/60 border border-slate-800 rounded-xl text-slate-100 placeholder-slate-500 text-sm tracking-[0.25em] focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition duration-150"
                            />
                            <p id="login-totp-help" className="text-xs text-slate-500">
                                If two-step verification is enabled, enter the current code from your authenticator app.
                            </p>
                        </div>

                        <div className="space-y-1.5">
                            <label htmlFor="login-recovery-code" className="block text-xs font-medium text-slate-300">
                                Recovery code <span className="text-slate-500">(instead of authenticator code)</span>
                            </label>
                            <input
                                id="login-recovery-code"
                                type="text"
                                autoComplete="off"
                                value={recoveryCode}
                                onChange={(e) => setRecoveryCode(e.target.value.toUpperCase().replace(/[^A-F0-9-]/g, '').slice(0, 19))}
                                placeholder="XXXX-XXXX-XXXX-XXXX"
                                className="w-full px-3.5 py-2.5 bg-slate-950/60 border border-slate-800 rounded-xl text-slate-100 placeholder-slate-500 text-sm tracking-wider focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition duration-150"
                            />
                        </div>

                        <button
                            type="submit"
                            disabled={isCredentialsLoading || isGoogleLoading}
                            className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl text-sm font-semibold text-white bg-gradient-to-r from-indigo-600 via-indigo-500 to-violet-600 hover:from-indigo-500 hover:to-violet-500 active:scale-[0.98] shadow-lg shadow-indigo-600/25 disabled:opacity-60 disabled:cursor-not-allowed transition duration-150 cursor-pointer"
                        >
                            {isCredentialsLoading ? (
                                <>
                                    <Loader2 className="h-4 w-4 animate-spin" />
                                    <span>Authenticating...</span>
                                </>
                            ) : (
                                <span>Sign In with Password</span>
                            )}
                        </button>
                    </form>

                    {/* Passwordless email sign-in */}
                    <section className="space-y-3 rounded-xl border border-slate-800 bg-slate-950/40 p-4">
                        <div>
                            <h2 className="text-sm font-semibold text-slate-100">Sign in with an email code</h2>
                            <p className="mt-1 text-xs text-slate-400">No password needed. Your authenticator code is still required if two-step verification is enabled.</p>
                        </div>
                        {!emailOtpChallenge ? (
                            <button type="button" onClick={requestEmailLoginCode} disabled={isEmailOtpLoading || isCredentialsLoading || !email.trim()} className="w-full rounded-xl border border-indigo-500/40 px-4 py-2.5 text-sm font-semibold text-indigo-200 hover:bg-indigo-500/10 disabled:cursor-not-allowed disabled:opacity-50">
                                {isEmailOtpLoading ? "Sending code..." : "Email me a sign-in code"}
                            </button>
                        ) : (
                            <div className="space-y-3">
                                {emailOtpMessage && <p role="status" className="text-xs text-indigo-200">{emailOtpMessage}</p>}
                                <label htmlFor="login-email-otp" className="block text-xs font-medium text-slate-300">Six-digit email code</label>
                                <input id="login-email-otp" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={emailOtpCode} onChange={event => setEmailOtpCode(event.target.value.replace(/\\D/g, "").slice(0, 6))} placeholder="000000" className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-center text-lg tracking-[0.5em] text-slate-100 outline-none focus:border-indigo-500" />
                                <label htmlFor="login-email-otp-totp" className="block text-xs font-medium text-slate-300">Authenticator code <span className="text-slate-500">(if enabled)</span></label>
                                <input id="login-email-otp-totp" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={emailOtpTotpCode} onChange={event => setEmailOtpTotpCode(event.target.value.replace(/\\D/g, "").slice(0, 6))} placeholder="000000" className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-center text-lg tracking-[0.5em] text-slate-100 outline-none focus:border-indigo-500" />
                                <label htmlFor="login-email-otp-recovery" className="block text-xs font-medium text-slate-300">Recovery code <span className="text-slate-500">(instead of authenticator code)</span></label>
                                <input id="login-email-otp-recovery" autoComplete="off" value={emailOtpRecoveryCode} onChange={event => setEmailOtpRecoveryCode(event.target.value.toUpperCase().replace(/[^A-F0-9-]/g, "").slice(0, 19))} placeholder="XXXX-XXXX-XXXX-XXXX" className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm tracking-wider text-slate-100 outline-none focus:border-indigo-500" />
                                <button type="button" onClick={completeEmailOtpLogin} disabled={isEmailOtpLoading || emailOtpCode.length !== 6 || !emailOtpChallenge} className="w-full rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50">
                                    {isEmailOtpLoading ? "Verifying..." : "Verify and sign in"}
                                </button>
                                <button type="button" onClick={() => { setEmailOtpChallenge(""); setEmailOtpCode(""); setEmailOtpTicket(""); setEmailOtpTotpCode(""); setEmailOtpRecoveryCode(""); setEmailOtpMessage("") }} disabled={isEmailOtpLoading} className="w-full text-xs text-slate-400 hover:text-slate-200">Use a different email or request a new code</button>
                            </div>
                        )}
                    </section>

                    {/* Divider */}
                    <div className="relative flex items-center justify-center">
                        <div className="absolute inset-0 flex items-center">
                            <div className="w-full border-t border-slate-800" />
                        </div>
                        <span className="relative px-3 bg-slate-900/90 text-slate-400 text-xs uppercase tracking-wider font-medium">
                            Or continue with
                        </span>
                    </div>

                    {/* Google OAuth Login Button */}
                    <button
                        type="button"
                        onClick={loginWithGoogle}
                        disabled={isGoogleLoading || isCredentialsLoading || isEmailOtpLoading}
                        className="w-full flex items-center justify-center gap-3 py-2.5 px-4 rounded-xl text-sm font-medium text-slate-200 bg-slate-950/70 hover:bg-slate-800/80 border border-slate-800 hover:border-slate-700 active:scale-[0.98] shadow-sm disabled:opacity-60 disabled:cursor-not-allowed transition duration-150 cursor-pointer"
                    >
                        {isGoogleLoading ? (
                            <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
                        ) : (
                            <Image src={googleIcon} alt="Google logo" width={18} height={18} />
                        )}
                        <span>Sign In with Google</span>
                    </button>

                    {/* Navigation Link to Signup */}
                    <div className="text-center pt-2">
                        <p className="text-xs text-slate-400">
                            Don&apos;t have an account?{' '}
                            <Link
                                href="/signup"
                                className="font-semibold text-indigo-400 hover:text-indigo-300 underline underline-offset-4 transition"
                            >
                                Create an account
                            </Link>
                        </p>
                    </div>
                </div>
            </div>
        </main>
    )
}

export default Login
