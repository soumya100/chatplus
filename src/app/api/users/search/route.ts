import { authOptions } from "@/lib/auth"
import { db } from "@/lib/db"
import { findDiscoveryCandidates } from "@/lib/user-discovery"
import { rateLimit } from "@/lib/ratelimit"
import { getServerSession } from "next-auth"

export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
    try {
        const session = await getServerSession(authOptions)
        if (!session?.user?.id) {
            return new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 })
        }

        const { searchParams } = new URL(req.url)
        const query = (searchParams.get('q') || '').trim().toLowerCase()

        if (!query || query.length < 1) {
            return Response.json([])
        }

        if (query.length > 100) return Response.json({ message: "Search query too long" }, { status: 400 })
        const limit = await rateLimit(session.user.id, "user_search", { limit: 60, windowSeconds: 60 })
        if (!limit.success) return Response.json({ message: "Too many searches. Please try again shortly." }, { status: 429, headers: { "Retry-After": "60" } })

        const limitedMatches = (await findDiscoveryCandidates(query)).slice(0, 15)
        if (!limitedMatches.length) return Response.json([], { headers: { "Cache-Control": "private, no-store" } })

        // 4. Batch query relationship status (friends / requests)
        const statusPipeline = db.pipeline()
        for (const u of limitedMatches) {
            statusPipeline.sismember(`user:${session.user.id}:friends`, u.id)
            statusPipeline.sismember(`user:${u.id}:incoming_friend_requests`, session.user.id)
            statusPipeline.sismember(`user:${session.user.id}:incoming_friend_requests`, u.id)
        }
        const statusResults = await statusPipeline.exec()

        const finalResults = limitedMatches.map((u, i) => {
            const isFriend = Number(statusResults[i * 3]) === 1
            const isPending = Number(statusResults[i * 3 + 1]) === 1
            const hasRequestedMe = Number(statusResults[i * 3 + 2]) === 1
            const isSelf = u.id === session.user.id

            return {
                id: u.id,
                name: u.name,
                email: u.email,
                image: u.image,
                isSelf,
                isFriend,
                isPending,
                hasRequestedMe
            }
        })

        return Response.json(finalResults, { headers: { "Cache-Control": "private, no-store" } })
    } catch (error) {
        console.error("User search error:", error)
        return new Response(JSON.stringify({ message: "Search failed" }), { status: 500 })
    }
}

