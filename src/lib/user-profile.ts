/**
 * Converts a stored Redis user record into the public profile contract.
 * Authentication data (password hashes, TOTP secrets, recovery-code hashes,
 * suspension metadata, and future private fields) must never reach clients.
 */
export function toPublicUserProfile(value: unknown): User | null {
  try {
    const record = (typeof value === "string" ? JSON.parse(value) : value) as Record<string, unknown> | null
    if (!record || typeof record.id !== "string" || !record.id) return null
    return {
      id: record.id,
      name: typeof record.name === "string" ? record.name : "",
      email: typeof record.email === "string" ? record.email : "",
      image: typeof record.image === "string" ? record.image : "",
      ...(typeof record.createdAt === "number" ? { createdAt: record.createdAt } : {}),
    }
  } catch {
    return null
  }
}
