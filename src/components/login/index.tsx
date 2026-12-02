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
    const [twoFactorStep, setTwoFactorStep] = useState(false)
    const [challengeToken, setChallengeToken] = useState('')
    const [factorMethod, setFactorMethod] = useState<'authenticator' | 'recovery'>('authenticator')
    const [showPassword, setShowPassword] = useState(false)
    const [isCredentialsLoading, setIsCredentialsLoading] = useState(false)
    const [isGoogleLoading, setIsGoogleLoading] = useState(false)
    const [errorMessage, setErrorMessage] = useState<string | null>(null)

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
        const oauthChallenge = searchParams.get('twoFactorToken')
        if (oauthChallenge && /^[a-f0-9]{64}$/.test(oauthChallenge)) {
            setChallengeToken(oauthChallenge)
            setTwoFactorStep(true)
            setErrorMessage(null)
        }
    }, [searchParams])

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
        if (!twoFactorStep && (!email.trim() || !password)) { setErrorMessage('Please enter both email and password.'); return }
        if (twoFactorStep && !challengeToken) { setErrorMessage('Your two-step verification session expired. Please sign in again.'); return }
        setIsCredentialsLoading(true)
        try {
            if (!twoFactorStep) {
                const primary = await fetch('/api/auth/login/primary', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email.trim().toLowerCase(), password }) })
                const primaryResult = await primary.json()
                if (!primary.ok) { setErrorMessage(primaryResult.message || 'Invalid email or password.'); setIsCredentialsLoading(false); return }
                if (primaryResult.requiresTwoFactor) { setChallengeToken(primaryResult.challengeToken); setTwoFactorStep(true); setIsCredentialsLoading(false); return }
            }
            const result = await signIn('credentials', { ...(twoFactorStep ? { challengeToken, ...(factorMethod === 'authenticator' ? { totpCode: totpCode.trim() } : { recoveryCode: recoveryCode.trim() }) } : { email: email.trim().toLowerCase(), password }), redirect: false })
            if (!result) { setErrorMessage('Unable to connect to authentication server.'); setIsCredentialsLoading(false); return }
            if (result.error) { setErrorMessage(twoFactorStep ? 'The verification code is invalid, expired, or already used.' : 'Unable to complete sign in. Please try again.'); setIsCredentialsLoading(false); return }
            toast.success('Welcome back!')
            window.location.href = '/dashboard'
        } catch (error) { console.error('Credentials login error:', error); setErrorMessage('An unexpected error occurred. Please try again.'); toast.error('Something went wrong. Please try again.'); setIsCredentialsLoading(false) }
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
                                    required={!twoFactorStep}
                                    disabled={twoFactorStep}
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
                                    required={!twoFactorStep}
                                    disabled={twoFactorStep}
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

                        {twoFactorStep && (
                            <div className="space-y-3 rounded-xl border border-indigo-500/30 bg-indigo-950/20 p-4 animate-in fade-in duration-200">
                                <div><p className="text-sm font-semibold text-white">Two-step verification</p><p className="mt-1 text-xs text-slate-400">Your primary sign-in was successful. Verify your identity to continue.</p></div>
                                <div className="grid grid-cols-2 gap-2">
                                    <button type="button" onClick={() => { setFactorMethod('authenticator'); setRecoveryCode('') }} className="rounded-lg border border-indigo-400 bg-indigo-500/20 px-3 py-2 text-xs font-medium text-indigo-200">Authenticator app</button>
                                    <button type="button" onClick={() => { setFactorMethod('recovery'); setTotpCode('') }} className="rounded-lg border border-slate-700 px-3 py-2 text-xs font-medium text-slate-400 hover:text-white">Recovery code</button>
                                </div>
                                {factorMethod === 'authenticator' ? (
                                    <input id="login-totp" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={totpCode} onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="Enter 6-digit code" aria-label="Authenticator code" className="w-full px-3.5 py-2.5 bg-slate-950/60 border border-slate-700 rounded-xl text-slate-100 placeholder-slate-500 text-sm tracking-[0.25em] focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" />
                                ) : (
                                    <input id="login-recovery-code" type="text" autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} maxLength={19} required value={recoveryCode} onChange={(e) => setRecoveryCode(e.target.value.toUpperCase().replace(/[^A-F0-9-]/g, '').slice(0, 19))} placeholder="XXXX-XXXX-XXXX-XXXX" aria-label="Recovery code" className="w-full px-3.5 py-2.5 bg-slate-950/60 border border-slate-700 rounded-xl text-slate-100 placeholder-slate-500 text-sm tracking-wider focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" />
                                )}
                                <button type="button" onClick={() => { setTwoFactorStep(false); setChallengeToken(''); setTotpCode(''); setRecoveryCode(''); setErrorMessage(null) }} className="text-xs text-slate-400 hover:text-white">Back to primary sign in</button>
                            </div>
                        )}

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
                                <span>{twoFactorStep ? "Verify and Continue" : "Sign In with Password"}</span>
                            )}
                        </button>
                    </form>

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
                    {!twoFactorStep && <button
                        type="button"
                        onClick={loginWithGoogle}
                        disabled={isGoogleLoading || isCredentialsLoading}
                        className="w-full flex items-center justify-center gap-3 py-2.5 px-4 rounded-xl text-sm font-medium text-slate-200 bg-slate-950/70 hover:bg-slate-800/80 border border-slate-800 hover:border-slate-700 active:scale-[0.98] shadow-sm disabled:opacity-60 disabled:cursor-not-allowed transition duration-150 cursor-pointer"
                    >
                        {isGoogleLoading ? (
                            <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
                        ) : (
                            <Image src={googleIcon} alt="Google logo" width={18} height={18} />
                        )}
                        <span>Sign In with Google</span>
                    </button>}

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
