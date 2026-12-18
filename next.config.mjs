/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  serverExternalPackages: ["@vercel/blob"],
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'lh3.googleusercontent.com',
      },
      {
        protocol: 'https',
        hostname: 'api.dicebear.com',
      },
      {
        protocol: 'https',
        hostname: 'avatars.githubusercontent.com',
      },
      {
        protocol: 'https',
        hostname: '**.public.blob.vercel-storage.com',
        pathname: '/**',
      },
    ],
  },
  // VAPT Security Hardening: Defense-in-depth HTTP Response Headers
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          // Next.js hydrates with inline scripts. Avoid an unsafe-inline script
          // exception while enforcing independent document restrictions.
          {
            key: 'Content-Security-Policy',
            value: "base-uri 'none'; object-src 'none'; frame-ancestors 'none'; script-src-attr 'none'",
          },
          {
            key: 'Cross-Origin-Resource-Policy',
            value: 'same-origin',
          },
          {
            key: 'Cross-Origin-Opener-Policy',
            value: 'same-origin-allow-popups',
          },
          {
            key: 'X-Frame-Options',
            value: 'DENY', // Mitigates Clickjacking attacks
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff', // Mitigates MIME type confusion and sniffing
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin', // Prevents sensitive URL parameter leakage
          },
          {
            key: 'X-XSS-Protection',
            value: '1; mode=block', // Legacy browser XSS filter
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(self), microphone=(self), geolocation=(), browsing-topics=()', // Grants media recording capabilities to self origin while blocking external tracking
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload', // Enforces HTTPS
          },
        ],
      },
    ]
  },
}

export default nextConfig
