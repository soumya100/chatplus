import type { Session, User } from "next-auth"
import type { JWT } from "next-auth/jwt"

type UserId = string

declare module "next-auth/jwt" {
  interface JWT {
    id: UserId
    isSuperAdmin: boolean
    authVersion?: number
    mfaPending?: boolean
    mfaUserId?: string
    mfaChallengeIssuedAt?: number
    mfaChallengeId?: string
    authenticatedAt?: number
  }
}

declare module "next-auth" {
  interface Session {
    user: User & {
      id: UserId
      isSuperAdmin: boolean
      mfaPending?: boolean
      authVersion?: number
      authenticatedAt?: number
    }
  }
}