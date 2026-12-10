// Shared browser-safe verification of the exact enrollment statement.
export type EnrollmentPublicIdentity = { deviceId: string; name: string; ed25519: string; curve25519: string }
export type EnrollmentChallenge = { challengeId: string; statement: string; expiresAt: number }

export function validateEnrollmentStatement(challenge: EnrollmentChallenge, accountId: string, origin: string, device: EnrollmentPublicIdentity, now = Date.now()) {
  if (!challenge || typeof challenge.statement !== "string" || challenge.statement.length > 4096 ||
      typeof challenge.challengeId !== "string" || !/^[a-f0-9]{64}$/.test(challenge.challengeId) ||
      !Number.isSafeInteger(challenge.expiresAt) || challenge.expiresAt <= now || challenge.expiresAt > now + 125_000) {
    throw new Error("Invalid or expired enrollment challenge")
  }
  const tuple: unknown = JSON.parse(challenge.statement)
  if (!Array.isArray(tuple) || tuple.length !== 10 || !Number.isSafeInteger(tuple[3]) || tuple[3] < 0) throw new Error("Invalid enrollment statement")
  const expected = JSON.stringify(["chatplus-e2ee-device-registration-v1", origin, accountId, tuple[3],
    challenge.challengeId, device.deviceId, device.name, device.ed25519, device.curve25519, challenge.expiresAt])
  if (challenge.statement !== expected) throw new Error("Enrollment challenge does not match this account and device")
  return expected
}
