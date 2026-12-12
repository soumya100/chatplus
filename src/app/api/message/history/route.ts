import {groupMembershipGeneration} from "@/lib/group"
import { conversationPolicyKey, PLAINTEXT_POLICY_ERROR } from "@/lib/e2ee/conversation-policy"
import { authOptions } from "@/lib/auth"
import { hasCurrentChatAccess, getDirectChatAuthorization, directChatAuthorizationCurrent, groupRosterFingerprint } from "@/lib/chat-access"
import { db } from "@/lib/db"
import { groupPreferencesKey, parseStoredGroupPreferences } from "@/lib/group-preferences"
import { messageValidator } from "@/lib/validations/message"
import { pusherServer } from "@/lib/pusher"
import { toPusherKey } from "@/lib/utils"
import { getServerSession } from "next-auth"
import { z } from "zod"

const historyQueryValidator = z.object({
    chatId: z.string(),
    cursor: z.coerce.number().optional(),
    limit: z.coerce.number().min(1).max(50).default(30)
})

export async function GET(req: Request) {
    try {
        const session = await getServerSession(authOptions)
        if (!session?.user?.id || session.user.mfaPending) {
            return new Response('Unauthorized', { status: 401 })
        }

        const url = new URL(req.url)
        const params = Object.fromEntries(url.searchParams.entries())
        const { chatId, cursor, limit } = historyQueryValidator.parse(params)

        if (!(await hasCurrentChatAccess(db, chatId, session.user.id))) return new Response("Forbidden", { status: 403 })
        const direct=chatId.startsWith("group--")?null:await getDirectChatAuthorization(db,chatId,session.user.id)
        if(!chatId.startsWith("group--")&&!direct)return new Response("Forbidden",{status:403})
        const accessCurrent=()=>direct?directChatAuthorizationCurrent(db,chatId,direct):hasCurrentChatAccess(db,chatId,session.user.id)
        const policyKey = conversationPolicyKey(chatId)
        if (await db.exists(policyKey)) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })

        // A message and its outbox event are persisted atomically. If the
        // original Pusher publish failed, any authorized history reconnect
        // retries pending chat events and acknowledges only successful sends.
        const deliveryKey = `chat:${chatId}:delivery:outbox`
        const pendingDeliveries = await db.zrange(deliveryKey, 0, 19) as unknown[]
        for (const raw of pendingDeliveries) {
            const serialized = typeof raw === "string" ? raw : JSON.stringify(raw)
            try {
                const delivery = JSON.parse(serialized) as { event: string; payload: unknown; friendshipGeneration?:string; groupRoster?:string; groupGeneration?:number }
                if (delivery.event !== "incoming-message" || !delivery.payload) continue
                if (await db.exists(policyKey)) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
                if(!(await accessCurrent()))return new Response("Forbidden",{status:403})
                if(direct&&(delivery.friendshipGeneration??"")!==direct.generation){
                    // Remove obsolete queued delivery, not the stored message.
                    await db.zrem(deliveryKey,serialized)
                    continue
                }
                if(chatId.startsWith("group--")){
                    const groupId=chatId.slice(7)
                    const members=await db.smembers(`group:${groupId}:members`) as string[]
                    const rawGroup=await db.get(`group:${groupId}`)
                    const group=typeof rawGroup==="string"?JSON.parse(rawGroup):rawGroup
                    const generation=groupMembershipGeneration(group)
                    if(generation===null)return new Response("Group unavailable",{status:409})
                    if(delivery.groupRoster!==groupRosterFingerprint(members)||delivery.groupGeneration!==generation){
                        // Old/unbound group events are not replayed to a changed audience.
                        await db.zrem(deliveryKey,serialized)
                        continue
                    }
                    if(!(await db.exists(`group:${groupId}`))||!(await accessCurrent()))return new Response("Forbidden",{status:403})
                }
                if(await db.exists(policyKey))return new Response(PLAINTEXT_POLICY_ERROR,{status:409})
                await pusherServer.trigger(toPusherKey(`private-chat:${chatId}`), delivery.event, delivery.payload)
                await db.zrem(deliveryKey, serialized)
            } catch (deliveryError) {
                // Keep failed events in Redis; the next reconnect/history fetch retries.
                console.error("[message/history] Pending realtime delivery retained for retry:", deliveryError)
            }
        }

        let rawMessages: unknown[] = []

        if (cursor) {
            // Fetch older messages strictly before cursor timestamp (newest of the old first)
            rawMessages = await db.zrange(
                `chat:${chatId}:messages`,
                `(${cursor}` as `(${number}`,
                '-inf',
                { byScore: true, rev: true, offset: 0, count: limit }
            )
        } else {
            // Initial fetch of latest messages: get slice from end, then reverse
            const latestSlice = (await db.zrange(`chat:${chatId}:messages`, -limit, -1)) as unknown[]
            rawMessages = [...latestSlice].reverse()
        }

        const messages: Message[] = []
        for (const raw of rawMessages) {
            try {
                const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
                const validated = messageValidator.parse(parsed)
                if (!validated.expiresAt || validated.expiresAt > Date.now()) messages.push(validated)
            } catch {
                // skip corrupted message
            }
        }

        // Use the raw page boundary, not the filtered list. Expired or malformed
        // rows must not make the client believe that older history is exhausted.
        const boundaryRaw = rawMessages.length ? rawMessages[rawMessages.length - 1] : null
        let nextCursor: number | null = null
        if (boundaryRaw) {
            try {
                const boundary = typeof boundaryRaw === "string" ? JSON.parse(boundaryRaw) : boundaryRaw
                if (typeof boundary?.timestamp === "number") nextCursor = boundary.timestamp
            } catch {
                nextCursor = null
            }
        }

        // Apply each sender's current group-level photo visibility preference
        // to historical messages as well as to newly broadcast messages.
        if (chatId.startsWith("group--") && messages.length) {
            const groupId = chatId.slice("group--".length)
            const senderIds = Array.from(new Set(messages.map(message => message.senderId).filter(id => id !== "system")))
            if (senderIds.length) {
                const preferencesPipeline = db.pipeline()
                senderIds.forEach(senderId => preferencesPipeline.get(groupPreferencesKey(senderId, groupId)))
                const preferenceRows = await preferencesPipeline.exec()
                const hiddenSenders = new Set<string>()
                preferenceRows.forEach((raw, index) => {
                    const stored = parseStoredGroupPreferences(raw)
                    // Fail closed: an undecodable preference record must not
                    // expose a photo the sender may have wanted hidden.
                    if (stored.status === "corrupt" || stored.preferences.hideProfilePhoto) {
                        hiddenSenders.add(senderIds[index])
                    }
                })
                messages.forEach(message => {
                    if (hiddenSenders.has(message.senderId)) message.senderImg = undefined
                })
            }
        }

        if (await db.exists(policyKey)) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
        if(!(await accessCurrent()))return new Response("Forbidden",{status:403})
        if(await db.exists(policyKey))return new Response(PLAINTEXT_POLICY_ERROR,{status:409})
        return Response.json({
            messages,
            hasMore: rawMessages.length === limit,
            nextCursor
        }, { headers: { "Cache-Control": "private, no-store" } })

    } catch (error) {
        if (error instanceof z.ZodError) {
            return new Response('Invalid query parameters', { status: 422 })
        }
        return new Response('Internal Server Error', { status: 500 })
    }
}

