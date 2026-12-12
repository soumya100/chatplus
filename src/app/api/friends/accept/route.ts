import { randomBytes } from "node:crypto"
import { friendshipGenerationKey } from "@/lib/e2ee/friendship-generation"
import { fetchRedis } from "@/helpers/redis"
import { authOptions } from "@/lib/auth"
import { toPublicUserProfile } from "@/lib/user-profile"
import { db } from "@/lib/db"
import { pusherServer } from "@/lib/pusher"
import { toPusherKey } from "@/lib/utils"
import { getServerSession } from "next-auth"
import { z } from "zod"

// Recheck and consume the request in the same transaction that establishes
// both friendship indexes and rotates the generation. No consent or policy
// record can be activated by this operation.
const atomicAcceptFriendship = `
-- chatplus-friendship-accept-v2
if ARGV[1] == ARGV[2] then return 0 end
if redis.call("SISMEMBER",KEYS[1],ARGV[2]) == 1 then return 0 end
if redis.call("SISMEMBER",KEYS[3],ARGV[2]) ~= 1 then return 0 end
if redis.call("EXISTS",KEYS[5],KEYS[6]) ~= 2 then return 0 end
local a = cjson.decode(redis.call("GET",KEYS[5]))
local b = cjson.decode(redis.call("GET",KEYS[6]))
if a.id ~= ARGV[1] or b.id ~= ARGV[2] or
  (a.suspendedAt and a.suspendedAt ~= cjson.null) or (b.suspendedAt and b.suspendedAt ~= cjson.null) then return 0 end
redis.call("SADD",KEYS[1],ARGV[2])
redis.call("SADD",KEYS[2],ARGV[1])
redis.call("SREM",KEYS[3],ARGV[2])
redis.call("SET",KEYS[4],ARGV[3])
return 1
`

export async function POST(req: Request) {
    try {
        const body = await req.json()

        const { id: idToAdd } = z.object({ id: z.string() }).parse(body)

        const session = await getServerSession(authOptions)

        //checking if the user is logged in or not
        if (!session?.user?.id || session.user.mfaPending) {
            return new Response('UnAuthorized', { status: 401 })
        }

        //verify if both users are not already friends
        const isAlreadyFriends = await fetchRedis('sismember',
            `user:${session.user.id}:friends`, idToAdd)

        if (isAlreadyFriends) {
            return new Response('Already friends', { status: 400 })
        }

        //checking if he already has the incoming friend request
        const hasFriendRequest = await fetchRedis('sismember',
            `user:${session.user.id}:incoming_friend_requests`,
            idToAdd)

        if (!hasFriendRequest) {
            return new Response("No friend request", { status: 400 })
        }

        const [userRaw, friendRaw] = (await Promise.all([
            fetchRedis('get', `user:${session.user.id}`),
            fetchRedis('get', `user:${idToAdd}`)
        ])) as [string, string]

        const user = toPublicUserProfile(userRaw)
        const friend = toPublicUserProfile(friendRaw)
        if (!user || !friend) return new Response("User profile unavailable", { status: 404 })

        const actor = session.user.id
        const accepted = await db.eval(atomicAcceptFriendship, [
            `user:${actor}:friends`, `user:${idToAdd}:friends`, `user:${actor}:incoming_friend_requests`,
            friendshipGenerationKey(actor,idToAdd), `user:${actor}`, `user:${idToAdd}`
        ], [actor,idToAdd,randomBytes(32).toString("hex")])
        if (Number(accepted) !== 1) return new Response("Friend request changed or account unavailable", { status: 409 })

        // Notify both users in real-time on private channels
        await Promise.all([
            pusherServer.trigger(toPusherKey(`private-user:${idToAdd}:friends`), 'new_friend', user),
            pusherServer.trigger(toPusherKey(`private-user:${session.user.id}:friends`), 'new_friend', friend),
        ])
        
        return new Response('OK')

    } catch (error) {
        console.error(error)

        if (error instanceof z.ZodError) {
            return new Response('Invalid request payload', { status: 422 })
        }

        return new Response('Invalid request', { status: 400 })
    }
}