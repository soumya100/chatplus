import type { EnrollmentPublicIdentity } from "./enrollment-contract"

export type DirectoryDevice = EnrollmentPublicIdentity & { revokedAt: number | null }
export type IdentityPin = { deviceId: string; ed25519: string; curve25519: string; comparedAt: number }
export type ComparisonStatus = "uncompared" | "matched" | "changed" | "revoked"

function canonicalKey(value: unknown): value is string {
  // Unpadded 32-byte base64 has 43 characters; the last character
  // must have zero padding bits. No private-key material is accepted.
  return typeof value === "string" && /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(value)
}

export function publicIdentityCode(scope: string, device: EnrollmentPublicIdentity) {
  if (!/^[a-f0-9]{64}$/.test(scope) || !/^[A-Za-z0-9_-]{8,64}$/.test(device.deviceId) ||
      !canonicalKey(device.ed25519) || !canonicalKey(device.curve25519)) throw new Error("Invalid public identity")
  return JSON.stringify(["chatplus-public-device-v2", scope, device.deviceId, device.ed25519, device.curve25519])
}

export function comparisonStatus(device: DirectoryDevice, pin?: IdentityPin): ComparisonStatus {
  if (device.revokedAt !== null) return "revoked"
  if (!pin) return "uncompared"
  return pin.deviceId === device.deviceId && pin.ed25519 === device.ed25519 && pin.curve25519 === device.curve25519 ? "matched" : "changed"
}

// The code must come from the other device through an independently trusted
// channel. This is a local manual comparison, not an interactive SAS ceremony,
// cross-signing, key distribution, or proof that the remote device is online.
export function comparePublicIdentity(scope: string, localDeviceId: string, target: DirectoryDevice, code: string, previous?: IdentityPin, now = Date.now()): IdentityPin {
  if (target.revokedAt !== null || target.deviceId === localDeviceId) throw new Error("Select another active device")
  if (previous && comparisonStatus(target, previous) !== "matched") throw new Error("Previously compared keys have changed. Remove the comparison explicitly before comparing again.")
  if (typeof code !== "string" || code.length > 512 || code.trim() !== publicIdentityCode(scope, target)) throw new Error("Public identity does not match. Do not trust this device.")
  return { deviceId: target.deviceId, ed25519: target.ed25519, curve25519: target.curve25519, comparedAt: previous?.comparedAt ?? now }
}
