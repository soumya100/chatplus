// IDs are time bounded so a retry cannot become a new write after its
// Redis idempotency record expires. Keep records longer than acceptance.
export const COMMUNITY_RETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
export const COMMUNITY_REQUEST_TTL_SECONDS = 8 * 24 * 60 * 60
export const COMMUNITY_REQUEST_ID_PATTERN = /^v1-(\d{13})-([A-Za-z0-9_-]{16,80})$/

export function validateCommunityRequestId(id: string, now = Date.now()): "valid" | "expired" | "invalid" {
  const match = COMMUNITY_REQUEST_ID_PATTERN.exec(id)
  if (!match) return "invalid"
  const issuedAt = Number(match[1])
  if (issuedAt > now + 5 * 60 * 1000) return "invalid"
  if (now - issuedAt >= COMMUNITY_RETRY_WINDOW_MS) return "expired"
  return "valid"
}
