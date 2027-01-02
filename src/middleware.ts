import { getToken } from "next-auth/jwt"
import { withAuth } from "next-auth/middleware"
import { NextResponse } from "next/server"

export default withAuth(
  async function middleware(req) {
    const pathname = req.nextUrl.pathname
    const token = await getToken({ req })
    const isAuthPage = pathname.startsWith("/login") || pathname.startsWith("/signup")
    const isAuthenticated = Boolean(token?.id && typeof token.id === "string" && !token.mfaPending)
    const isMfaPending = Boolean(token?.mfaPending)
    const sensitiveRoutes = ["/dashboard", "/settings"]
    const isAccessingSensitiveRoute = sensitiveRoutes.some((route) => pathname.startsWith(route))

    // A restricted MFA-pending JWT is not an authenticated application session.
    // Only NextAuth's protocol endpoints may be reached until the second factor
    // is verified; all other API routes are denied even if they only check for
    // the presence of a session object.
    if (isMfaPending) {
      if (pathname.startsWith("/api/")) {
        const pendingProtocol = new Set(["/api/auth/session", "/api/auth/csrf", "/api/auth/signout", "/api/auth/providers"])
        if (pendingProtocol.has(pathname)) return NextResponse.next()
        return NextResponse.json({ message: "Complete two-step verification to continue." }, { status: 401 })
      }
      if (isAuthPage) return NextResponse.next()
      if (pathname === "/" || isAccessingSensitiveRoute) {
        return NextResponse.redirect(new URL("/login?mfa=1", req.url))
      }
    }

    if (isAuthPage) {
      if (isAuthenticated) return NextResponse.redirect(new URL("/dashboard", req.url))
      return NextResponse.next()
    }

    if (isAccessingSensitiveRoute && !isAuthenticated) {
      return NextResponse.redirect(new URL("/login", req.url))
    }

    if (pathname === "/") {
      return NextResponse.redirect(new URL(isAuthenticated ? "/dashboard" : "/login", req.url))
    }

    // Evaluate a stricter policy on dynamic authenticated pages first.
    // Next uses the request policy to nonce its bootstrap scripts. Keep
    // diagnostic events local to the browser and never forward page URLs.
    if (isAccessingSensitiveRoute && isAuthenticated && process.env.NODE_ENV === "production") {
      const nonce = btoa(crypto.randomUUID())
      const policy = [
        "base-uri 'none'", "object-src 'none'",
        "script-src 'nonce-" + nonce + "' 'strict-dynamic' 'wasm-unsafe-eval'",
        "script-src-attr 'none'",
        "connect-src 'self' wss://*.pusher.com https://*.pusher.com https://*.pusherapp.com https://*.blob.vercel-storage.com",
      ].join("; ")
      const headers = new Headers(req.headers)
      headers.delete("Content-Security-Policy")
      headers.set("Content-Security-Policy-Report-Only", policy)
      const response = NextResponse.next({ request: { headers } })
      response.headers.set("Content-Security-Policy-Report-Only", policy)
      return response
    }

    return NextResponse.next()
  },
  {
    callbacks: {
      async authorized() {
        return true
      },
    },
  }
)

export const config = {
  matcher: ["/", "/login", "/signup", "/dashboard/:path*", "/settings/:path*", "/api/:path*"],
}
