import { createHash } from "node:crypto"
import { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse } from "@simplewebauthn/server"
import type { RegistrationResponseJSON, AuthenticationResponseJSON } from "@simplewebauthn/server"
import { db } from "./db"
import { passkeyPolicy, storePasskeyChallenge, consumePasskeyChallenge } from "./passkey-policy"
import { getPasskey, listPasskeys, insertPasskey, issuePasskeyTicket } from "./passkey-store"

type Account = { id: string; email: string; name?: string; suspendedAt?: number; auth?: { sessionVersion?: number } }
async function account(id: string): Promise<Account> {
  const raw = await db.get("user:" + id)
  const user = (typeof raw === "string" ? JSON.parse(raw) : raw) as Account | null
  if (!user || user.id !== id || user.suspendedAt || !user.email) throw new Error("Account unavailable")
  return user
}

function handle(id: string) {
  return createHash("sha256").update("chatplus-passkey:" + id).digest()
}

export async function registrationOptions(userId: string) {
  const policy = passkeyPolicy()
  const user = await account(userId)
  const existing = await listPasskeys(userId, policy.origin)
  const options = await generateRegistrationOptions({
    rpName: policy.rpName,
    rpID: policy.rpID,
    userID: new Uint8Array(handle(userId)),
    userName: user.email,
    userDisplayName: user.name || user.email,
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    excludeCredentials: existing.map(({ id }) => ({ id })),
    timeout: 60000,
  })
  const challengeId = await storePasskeyChallenge({
    purpose: "register", challenge: options.challenge, userId,
    authVersion: Number(user.auth?.sessionVersion || 0), origin: policy.origin,
  })
  return { options, challengeId }
}

export async function registerPasskey(userId: string, challengeId: unknown, response: RegistrationResponseJSON, name: string) {
  const policy = passkeyPolicy()
  const challenge = await consumePasskeyChallenge(challengeId, "register", policy.origin, userId)
  const user = await account(userId)
  const version = Number(user.auth?.sessionVersion || 0)
  if (version !== challenge.authVersion) throw new Error("Session changed")
  const verification = await verifyRegistrationResponse({
    response, expectedChallenge: challenge.challenge, expectedOrigin: policy.origin,
    expectedRPID: policy.rpID, requireUserVerification: true,
  })
  if (!verification.verified || !verification.registrationInfo) throw new Error("Passkey verification failed")
  const credential = verification.registrationInfo.credential
  const saved = await insertPasskey({
    id: credential.id, userId, userHandle: handle(userId).toString("base64url"),
    publicKey: Buffer.from(credential.publicKey).toString("base64url"),
    counter: credential.counter, name, origin: policy.origin,
    createdAt: Date.now(), lastUsedAt: null,
  }, version)
  if (!saved) throw new Error("Unable to register passkey")
}

export async function authenticationOptions() {
  const policy = passkeyPolicy()
  const options = await generateAuthenticationOptions({
    rpID: policy.rpID, userVerification: "required", timeout: 60000,
  })
  const challengeId = await storePasskeyChallenge({
    purpose: "login", challenge: options.challenge, origin: policy.origin,
  })
  return { options, challengeId }
}

export async function authenticatePasskey(challengeId: unknown, response: AuthenticationResponseJSON) {
  const policy = passkeyPolicy()
  const challenge = await consumePasskeyChallenge(challengeId, "login", policy.origin)
  const stored = await getPasskey(response.id)
  if (!stored || stored.origin !== policy.origin || response.response.userHandle !== stored.userHandle) throw new Error("Invalid passkey")
  const user = await account(stored.userId)
  const verification = await verifyAuthenticationResponse({
    response, expectedChallenge: challenge.challenge, expectedOrigin: policy.origin,
    expectedRPID: policy.rpID, requireUserVerification: true,
    credential: { id: stored.id, publicKey: new Uint8Array(Buffer.from(stored.publicKey, "base64url")), counter: stored.counter },
  })
  if (!verification.verified) throw new Error("Passkey verification failed")
  const ticket = await issuePasskeyTicket(stored, verification.authenticationInfo.newCounter, Number(user.auth?.sessionVersion || 0))
  return { ticket }
}
