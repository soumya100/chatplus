import { db } from "@/lib/db"
import { toPublicUserProfile } from "@/lib/user-profile"

export function normalizeIdentifier(value: string) {
    return value.trim().toLowerCase()
}

export function matchRank(user: User, query: string): number {
    const email = normalizeIdentifier(user.email || "")
    const name = normalizeIdentifier(user.name || "")
    const compact = name.replace(/\s+/g, "")
    if (email === query) return 0
    if (name === query || compact === query) return 1
    if (name.startsWith(query) || compact.startsWith(query) || email.startsWith(query)) return 2
    return name.includes(query) || compact.includes(query) || email.includes(query) ? 3 : -1
}

export function discoverableProfile(raw: unknown, id: string): User | null {
    try {
        const record = typeof raw === "string" ? JSON.parse(raw) : raw
        if (!record || typeof record !== "object" || record.suspendedAt) return null
        const profile = toPublicUserProfile(record)
        return profile?.id === id ? profile : null
    } catch { return null }
}

export async function getDiscoverableUser(id: string): Promise<User | null> {
    return discoverableProfile(await db.get(`user:${id}`), id)
}

// Exact email lookups must not depend on the global directory or result cap.
export async function findDiscoveryCandidates(query: string): Promise<User[]> {
    const emailId = await db.get<string>(`user:email:${query}`)
    if (typeof emailId === "string" && emailId) {
        const exact = await getDiscoverableUser(emailId)
        if (exact && normalizeIdentifier(exact.email || "") === query) return [exact]
    }
    const [userIds, nameId] = await Promise.all([
        db.smembers<string[]>("users"),
        db.get<string>(`user:name:${query}`),
    ])
    const ids = Array.from(new Set([
        ...(typeof nameId === "string" && nameId ? [nameId] : []),
        ...userIds.filter(id => typeof id === "string" && id),
    ]))
    const matches: User[] = []
    // Bound individual pipeline sizes; malformed profiles must not poison discovery.
    for (let offset = 0; offset < ids.length; offset += 100) {
        const batch = ids.slice(offset, offset + 100)
        const pipeline = db.pipeline()
        for (const id of batch) pipeline.get(`user:${id}`)
        const results = await pipeline.exec()
        if (results.length !== batch.length) throw new Error("Incomplete user directory read")
        for (let i = 0; i < batch.length; i++) {
            const profile = discoverableProfile(results[i], batch[i])
            if (profile && matchRank(profile, query) >= 0) matches.push(profile)
        }
    }
    return matches.sort((a, b) => matchRank(a, query) - matchRank(b, query) || a.id.localeCompare(b.id))
}
