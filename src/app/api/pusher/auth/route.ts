import { authOptions } from '@/lib/auth'
import { db } from '@/lib/db'
import { getDirectChatAuthorization, directChatAuthorizationCurrent, type DirectChatAuthorization } from '@/lib/chat-access'
import { conversationPolicyKey } from '@/lib/e2ee/conversation-policy'
import { deviceRegistryOrigin } from '@/lib/e2ee/device-policy'
import { E2EE_WAKEUP_PREFIX, isOwnE2eeWakeupChannel } from '@/lib/e2ee/wakeup-contract'
import { pusherServer } from '@/lib/pusher'
import { getServerSession } from 'next-auth'

export async function POST(req: Request) {
    try {
        const session = await getServerSession(authOptions)
        if (!session?.user?.id || session.user.mfaPending) {
            return new Response('Unauthorized', { status: 401 })
        }

        const contentType = req.headers.get('content-type') || ''
        let socketId = ''
        let channelName = ''

        if (contentType.includes('application/x-www-form-urlencoded')) {
            const formData = await req.formData()
            socketId = formData.get('socket_id')?.toString() || ''
            channelName = formData.get('channel_name')?.toString() || ''
        } else {
            const body = await req.json().catch(() => ({}))
            socketId = body.socket_id || ''
            channelName = body.channel_name || ''
        }

        if (!socketId || !channelName) {
            return new Response('Missing socket_id or channel_name', { status: 400 })
        }

        if (typeof socketId !== 'string' || typeof channelName !== 'string') return new Response('Invalid channel request', { status: 400 })
        const isPresence = channelName.startsWith('presence-')
        let presenceGroupId: string | null = null

        let chatScope:string|null=null
        let direct:DirectChatAuthorization|null=null
        if (channelName.startsWith(E2EE_WAKEUP_PREFIX)) {
            if (!isOwnE2eeWakeupChannel(channelName, session.user.id) || !deviceRegistryOrigin() ||
                process.env.E2EE_KEY_DISTRIBUTION_ENABLED !== 'true' || process.env.E2EE_DEVICE_EVENTS_ENABLED !== 'true' ||
                process.env.E2EE_EXPERIMENTAL_MESSAGES_ENABLED !== 'true') return new Response('Forbidden', { status: 403 })
        } else if (channelName.startsWith('private-user__')) {
            const userId = channelName.replace('private-user__', '').split('__')[0]
            if (userId !== session.user.id) {
                return new Response('Forbidden', { status: 403 })
            }
        } else if (channelName.startsWith('private-chat__') || channelName.startsWith('presence-chat__')) {
            const prefix = channelName.startsWith('presence-') ? 'presence-chat__' : 'private-chat__'
            const chatId = channelName.slice(prefix.length)
            chatScope=chatId
            if(await db.exists(conversationPolicyKey(chatId)))return new Response('Forbidden',{status:403})

            // Group channel IDs have the form group--<groupId>; they must not
            // be interpreted as the two participant IDs of a direct chat.
            if (chatId.startsWith('group--')) {
                const groupId = chatId.slice('group--'.length)
                const isMember = await db.sismember(`group:${groupId}:members`, session.user.id)
                if (!isMember && !session.user.isSuperAdmin) return new Response('Forbidden', { status: 403 })
                if (isPresence) presenceGroupId = groupId
            } else {
                direct=await getDirectChatAuthorization(db,chatId,session.user.id)
                if (!direct) {
                    return new Response('Forbidden', { status: 403 })
                }
            }
        } else if (channelName.startsWith('presence-online-users')) {
            // All authenticated users can join global presence.
        } else {
            return new Response('Forbidden', { status: 403 })
        }

        const presenceData = isPresence
            ? {
                user_id: session.user.id,
                user_info: {
                    name: session.user.name || '',
                    email: session.user.email || '',
                    // Group presence is used only for online state in this UI.
                    // Do not disclose profile images through presence metadata.
                    image: presenceGroupId ? '' : session.user.image || '',
                },
            }
            : undefined

        if(chatScope){
            if(direct&&!(await directChatAuthorizationCurrent(db,chatScope,direct)))return new Response('Forbidden',{status:403})
            if(await db.exists(conversationPolicyKey(chatScope)))return new Response('Forbidden',{status:403})
        }
        const authResponse = pusherServer.authorizeChannel(socketId, channelName, presenceData)
        return new Response(JSON.stringify(authResponse), {
            headers: { 'Content-Type': 'application/json' },
        })
    } catch (error) {
        console.error('Pusher auth error:', error)
        return new Response('Internal Server Error', { status: 500 })
    }
}
