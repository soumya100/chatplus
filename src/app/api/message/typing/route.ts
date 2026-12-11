import { conversationPolicyKey, PLAINTEXT_POLICY_ERROR } from "@/lib/e2ee/conversation-policy"
import { getDirectChatAuthorization, directChatAuthorizationCurrent } from "@/lib/chat-access"
import { authOptions } from "@/lib/auth"
import { db } from "@/lib/db"
import { pusherServer } from "@/lib/pusher"
import { toPusherKey } from "@/lib/utils"
import { getServerSession } from "next-auth"
import { z } from "zod"

const typingValidator = z.object({
    chatId: z.string().min(1).max(256),
    isTyping: z.boolean().default(true)
})

export async function POST(req: Request) {
    try {
        const session = await getServerSession(authOptions)
        const userId = session?.user?.id
        if (!userId || session.user.mfaPending) return new Response("Unauthorized", { status: 401 })

        let body: unknown
        try {
            body = await req.json()
        } catch {
            return new Response("Invalid request payload", { status: 400 })
        }
        const parsed = typingValidator.safeParse(body)
        if (!parsed.success) return new Response("Invalid request payload", { status: 422 })
        const { chatId, isTyping } = parsed.data

        const direct=chatId.startsWith("group--")?null:await getDirectChatAuthorization(db,chatId,userId)
        if (chatId.startsWith("group--")) {
            const groupId = chatId.slice("group--".length)
            if (!groupId || (!(await db.sismember(`group:${groupId}:members`, userId)) && !session.user.isSuperAdmin)) {
                return new Response("Forbidden", { status: 403 })
            }
        } else if(!direct){
            return new Response("Forbidden",{status:403})
        }

        if (await db.exists(conversationPolicyKey(chatId))) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
        if(direct&&!(await directChatAuthorizationCurrent(db,chatId,direct)))return new Response("Forbidden",{status:403})
        if(await db.exists(conversationPolicyKey(chatId)))return new Response(PLAINTEXT_POLICY_ERROR,{status:409})
        await pusherServer.trigger(
            toPusherKey(`private-chat:${chatId}`),
            "user_typing",
            { userId, isTyping }
        )

        return new Response("OK")
    } catch (error) {
        console.error("[message/typing] Failed:", error)
        return new Response("Unable to update typing status", { status: 503 })
    }
}
