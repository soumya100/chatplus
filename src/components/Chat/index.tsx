"use client"
import { Avatar } from '@/common'
import { FC, useCallback, useEffect, useRef, useState } from 'react'
import Messages from './Messages'
import ChatInput from './ChatInput'
import { pusherClient } from '@/lib/pusher'
import { toPusherKey } from '@/lib/utils'
import { memberInvitesAllowed, resolveAdminIds } from '@/lib/group'
import { Search, UserPlus, X, Settings as SettingsIcon, Sparkles, Users, TimerReset } from 'lucide-react'
import axios from 'axios'
import { nanoid } from 'nanoid'
import toast from 'react-hot-toast'
import dynamic from 'next/dynamic'
import PinnedMessagesBanner from './PinnedMessagesBanner'
import { useRouter } from 'next/navigation'
import ReservedDraftNotice from "./ReservedDraftNotice"
import { enqueueOfflineMessage, listOfflineMessages, removeOfflineMessage } from '@/lib/offline-message-queue'
import { fetchChatEncryptionStatus, rememberDirectPolicy, requireLegacyMode, type ChatEncryptionStatus } from '@/lib/e2ee/chat-status-contract'
import Link from 'next/link'

// The group dialogs are only ever mounted after a user action, so they load
// lazily and keep their markup out of the first-load chat chunk.
const AddGroupMembersModal = dynamic(() => import('./AddGroupMembersModal'), { ssr: false })
const GroupSettingsModal = dynamic(() => import('./GroupSettingsModal'), { ssr: false })
const GroupFeaturesPanel = dynamic(() => import('./GroupFeaturesPanel'), { ssr: false })
const GroupMembersManager = dynamic(() => import('./GroupMembersManager'), { ssr: false })
const ExperimentalConversation = dynamic(() => import('./ExperimentalConversation'), { ssr: false })

interface ChatProps {
  chatPartner: User
  initialMessages: Message[]
  sessionId: string
  chatId: string
  sessionImg: string
  initialGroup?: Group
  initialPolicy?: 'legacy' | 'reserved'
  beforePlaintextSend?: () => Promise<void>
}

const LegacyChat: FC<ChatProps> = ({
  chatPartner,
  initialMessages,
  sessionId,
  chatId,
  sessionImg,
  initialGroup,
  beforePlaintextSend,
}) => {
  const router = useRouter()
  const isGroupChat = chatId.startsWith('group--')
  const [group, setGroup] = useState<Group | undefined>(initialGroup)
  const [isGroupSettingsOpen, setIsGroupSettingsOpen] = useState(false)
  const [isGroupFeaturesOpen, setIsGroupFeaturesOpen] = useState(false)
  const [isMembersManagerOpen, setIsMembersManagerOpen] = useState(false)
  const groupId = isGroupChat ? chatId.replace('group--', '') : ''
  const [messages, setMessages] = useState<Message[]>(initialMessages)
  const [isPartnerOnline, setIsPartnerOnline] = useState<boolean>(false)
  const [typingUserIds, setTypingUserIds] = useState<string[]>([])
  const isTyping = typingUserIds.length > 0
  const [isSearchOpen, setIsSearchOpen] = useState<boolean>(false)
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [replyingTo, setReplyingTo] = useState<Message | null>(null)
  const [isAddMembersModalOpen, setIsAddMembersModalOpen] = useState(false)
  const [existingMemberIds, setExistingMemberIds] = useState<string[]>(
    initialGroup?.memberIds || []
  )
  const [memberCount, setMemberCount] = useState<number>(
    initialGroup?.memberIds?.length || 0
  )
  const typingTimeoutsRef = useRef<Map<string, NodeJS.Timeout>>(new Map())
  const flushingOfflineQueueRef = useRef(false)

  const flushOfflineQueue = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.onLine || flushingOfflineQueueRef.current) return
    flushingOfflineQueueRef.current = true
    try {
      const queued = await listOfflineMessages(chatId, sessionId)
      for (const record of queued) {
        // Security status failure must not discard a legacy draft or replay it.
        if (beforePlaintextSend) await beforePlaintextSend()
        try {
          const response = await axios.post<Message>('/api/message/send', { ...record.payload, expectedSenderId: sessionId })
          await removeOfflineMessage(record.id, sessionId)
          setMessages(previous => previous.map(message =>
            message.clientRequestId === record.id || message.id === record.id
              ? { ...message, ...response.data, status: 'sent' }
              : message
          ))
        } catch (error: any) {
          // A transient/network failure remains queued. Permanent request errors
          // are not retried forever and are surfaced as failed messages.
          if (error?.response && error.response.status >= 400 && error.response.status < 500 && ![401, 408, 412, 429].includes(error.response.status)) {
            await removeOfflineMessage(record.id, sessionId)
            setMessages(previous => previous.map(message =>
              message.clientRequestId === record.id || message.id === record.id
                ? { ...message, status: 'error' }
                : message
            ))
          }
          break
        }
      }
    } catch (error) {
      console.error('[offline-queue] Unable to flush queued messages:', error)
    } finally {
      flushingOfflineQueueRef.current = false
    }
  }, [chatId, sessionId, beforePlaintextSend])

  const jumpToPinnedMessage = (messageId: string) => {
    const element = document.getElementById(`message-${messageId}`)
    if (!element) {
      toast("This message is not in the currently loaded history")
      return
    }
    element.scrollIntoView({ behavior: "smooth", block: "center" })
  }

  useEffect(() => {
    setMessages(initialMessages)
  }, [initialMessages])

  // Search recent server history as well as messages already loaded in the
  // current viewport. Debouncing and aborting stale requests keeps typing
  // responsive and prevents out-of-order search responses from winning.
  useEffect(() => {
    const query = searchQuery.trim()
    if (!isSearchOpen || query.length < 2) return
    const controller = new AbortController()
    const timeout = window.setTimeout(async () => {
      try {
        const response = await axios.get(
          `/api/message/search?chatId=${encodeURIComponent(chatId)}&query=${encodeURIComponent(query)}`,
          { signal: controller.signal }
        )
        const results = Array.isArray(response.data?.results) ? response.data.results as Message[] : []
        setMessages(previous => {
          const merged = new Map(previous.map(message => [message.id, message]))
          results.forEach(message => merged.set(message.id, { ...merged.get(message.id), ...message }))
          return Array.from(merged.values()).sort((a, b) => b.timestamp - a.timestamp)
        })
      } catch (error: any) {
        if (error?.name !== 'CanceledError' && error?.code !== 'ERR_CANCELED') {
          console.error('[message-search] Search request failed:', error)
        }
      }
    }, 300)
    return () => {
      window.clearTimeout(timeout)
      controller.abort()
    }
  }, [chatId, isSearchOpen, searchQuery])

  useEffect(() => {
    let active = true
    const restoreAndFlush = async () => {
      try {
        const queued = await listOfflineMessages(chatId, sessionId)
        if (!active) return
        setMessages(previous => {
          const known = new Set(previous.map(message => message.clientRequestId || message.id))
          const restored = queued
            .filter(record => !known.has(record.id))
            .map(record => ({
              ...record.payload,
              id: record.id,
              clientRequestId: record.id,
              senderId: sessionId,
              receiverId: chatPartner.id,
              timestamp: record.createdAt,
              status: 'queued' as const,
              isSeen: false,
            } as Message))
          return [...restored, ...previous]
        })
        if (navigator.onLine) void flushOfflineQueue()
      } catch (error) {
        console.error('[offline-queue] Unable to restore queued messages:', error)
      }
    }
    const onOnline = () => { void flushOfflineQueue() }
    void restoreAndFlush()
    window.addEventListener('online', onOnline)
    window.addEventListener('focus', onOnline)
    document.addEventListener('visibilitychange', onOnline)
    return () => {
      active = false
      window.removeEventListener('online', onOnline)
      window.removeEventListener('focus', onOnline)
      document.removeEventListener('visibilitychange', onOnline)
    }
  }, [chatId, sessionId, chatPartner.id, flushOfflineQueue])

  useEffect(() => {
    const typingTimeouts = typingTimeoutsRef.current
    setTypingUserIds([])
    // 1. Presence channel for tracking active partner in chat room
    const presenceChannelKey = toPusherKey(`presence-chat:${chatId}`)
    const presenceChannel = pusherClient.subscribe(presenceChannelKey) as any

    presenceChannel.bind('pusher:subscription_succeeded', (members: any) => {
      setIsPartnerOnline(Boolean(members.get(chatPartner.id)))
    })

    presenceChannel.bind('pusher:member_added', (member: any) => {
      if (member.id === chatPartner.id) {
        setIsPartnerOnline(true)
      }
    })

    presenceChannel.bind('pusher:member_removed', (member: any) => {
      if (member.id === chatPartner.id) {
        setIsPartnerOnline(false)
      }
    })

    // 2. Private channel for typing indicators
    const privateChannelKey = toPusherKey(`private-chat:${chatId}`)
    const privateChannel = pusherClient.subscribe(privateChannelKey)
    const userGroupsChannelKey = isGroupChat ? toPusherKey(`private-user:${sessionId}:groups`) : null
    const userGroupsChannel = userGroupsChannelKey ? pusherClient.subscribe(userGroupsChannelKey) : null

    const groupRemovedHandler = ({ groupId: removedGroupId }: { groupId: string }) => {
      if (removedGroupId !== groupId) return
      toast.error("You were removed from this group")
      pusherClient.unsubscribe(presenceChannelKey)
      pusherClient.unsubscribe(privateChannelKey)
      if (userGroupsChannelKey) pusherClient.unsubscribe(userGroupsChannelKey)
      router.push("/dashboard/chats")
    }

    const typingHandler = ({ userId, isTyping: typingState }: { userId: string; isTyping: boolean }) => {
      if (userId === sessionId || (!isGroupChat && userId !== chatPartner.id)) return

      setTypingUserIds(previous =>
        typingState
          ? (previous.includes(userId) ? previous : [...previous, userId])
          : previous.filter(id => id !== userId)
      )

      const existingTimeout = typingTimeoutsRef.current.get(userId)
      if (existingTimeout) clearTimeout(existingTimeout)
      typingTimeoutsRef.current.delete(userId)

      if (typingState) {
        const timeout = setTimeout(() => {
          setTypingUserIds(previous => previous.filter(id => id !== userId))
          typingTimeoutsRef.current.delete(userId)
        }, 3000)
        typingTimeoutsRef.current.set(userId, timeout)
      }
    }

    const applyGroupUpdate = (updatedGroup?: Group) => {
      if (!updatedGroup?.memberIds) return
      setGroup(updatedGroup)
      setExistingMemberIds(updatedGroup.memberIds)
      setMemberCount(updatedGroup.memberIds.length)
    }

    let profileRefresh = 0
    let disposed = false
    const groupUpdatedHandler = (updatedGroup: Group | { id: string; refresh: true }) => {
      if (updatedGroup.id !== groupId) return
      if ("refresh" in updatedGroup) {
        const request = ++profileRefresh
        void axios.get<Group[]>("/api/group/list").then(({ data }) => {
          if (!disposed && request === profileRefresh) applyGroupUpdate(data.find(item => item.id === groupId))
        }).catch(() => { if (!disposed) toast.error("Unable to refresh group details") })
      } else {
        profileRefresh++
        applyGroupUpdate(updatedGroup)
      }
    }
    const groupMembersUpdatedHandler = (payload: { group?: Group; updatedGroup?: Group }) => {
      applyGroupUpdate(payload.group || payload.updatedGroup)
    }
    const groupDeletedHandler = () => {
      toast.error("This group is no longer available")
      router.push("/dashboard/chats")
    }

    privateChannel.bind('user_typing', typingHandler)
    privateChannel.bind('group_updated', groupUpdatedHandler)
    privateChannel.bind('group_deleted', groupDeletedHandler)
    privateChannel.bind('group_members_updated', groupMembersUpdatedHandler)
    userGroupsChannel?.bind('group_removed', groupRemovedHandler)

    return () => {
      disposed = true
      pusherClient.unsubscribe(presenceChannelKey)
      pusherClient.unsubscribe(privateChannelKey)
      privateChannel.unbind('user_typing', typingHandler)
      privateChannel.unbind('group_updated', groupUpdatedHandler)
      privateChannel.unbind('group_deleted', groupDeletedHandler)
      privateChannel.unbind('group_members_updated', groupMembersUpdatedHandler)
      userGroupsChannel?.unbind('group_removed', groupRemovedHandler)
      if (userGroupsChannelKey) pusherClient.unsubscribe(userGroupsChannelKey)
      typingTimeouts.forEach(timeout => clearTimeout(timeout))
      typingTimeouts.clear()
    }
  }, [chatId, chatPartner.id, groupId, isGroupChat, router, sessionId])

  // Optimistic message sending handler
  const handleSendMessage = async (text: string, mediaPayload: any = {}, requestId?: string) => {
    if (beforePlaintextSend) await beforePlaintextSend()
    const tempId = requestId || `temp-${Date.now()}-${nanoid(6)}`
    const optimisticMessage: Message = {
      id: tempId,
      clientRequestId: tempId,
      senderId: sessionId,
      receiverId: chatPartner.id,
      text,
      timestamp: Date.now(),
      status: 'sending',
      isSeen: false,
      ...mediaPayload,
    }

    // 1. Immediate optimistic addition to UI
    setMessages((prev) => [optimisticMessage, ...prev.filter(message => !(message.senderId === sessionId && message.id === tempId))])

    try {
      // 2. Dispatch network request
      const response = await axios.post<Message>('/api/message/send', {
        text,
        chatId,
        requestId: tempId,
        ...mediaPayload,
        expectedSenderId: sessionId,
      })

      // 3. Mark as sent and reconcile with server payload
      setMessages((prev) =>
        prev.map((msg) =>
          msg.id === tempId ? { ...msg, ...response.data, status: 'sent' } : msg
        )
      )
    } catch (error: any) {
      // Persist the exact request (including its stable idempotency key) in
      // IndexedDB when offline or when the network response is unavailable.
      // Replaying the same requestId is safe even if the server committed it
      // but the response was lost.
      if (!error?.response || (typeof navigator !== 'undefined' && !navigator.onLine)) {
        try {
          await enqueueOfflineMessage({
            senderId: sessionId,
            id: tempId,
            chatId,
            createdAt: Date.now(),
            payload: { text, chatId, requestId: tempId, ...mediaPayload },
          })
          setMessages(prev => prev.map(msg => msg.id === tempId ? { ...msg, status: 'queued' } : msg))
          return
        } catch (queueError) {
          console.error('[offline-queue] Could not persist message:', queueError)
        }
      }
      setMessages((prev) =>
        prev.map((msg) => (msg.id === tempId ? { ...msg, status: 'error' } : msg))
      )
      throw error
    }
  }

  // Retry sending an errored message
  const handleRetryMessage = async (failedMsg: Message) => {
    if (beforePlaintextSend) {
      try { await beforePlaintextSend() } catch { toast.error('Conversation security status blocks plaintext retry.'); return }
    }
    setMessages((prev) =>
      prev.map((msg) => (msg.id === failedMsg.id ? { ...msg, status: 'sending' } : msg))
    )

    try {
      const response = await axios.post<Message>('/api/message/send', {
        text: failedMsg.text,
        chatId,
        mediaUrl: failedMsg.mediaUrl,
        mediaType: failedMsg.mediaType,
        fileName: failedMsg.fileName,
        fileSize: failedMsg.fileSize,
        duration: failedMsg.duration,
        replyTo: failedMsg.replyTo,
        requestId: failedMsg.id,
        expectedSenderId: sessionId,
      })

      setMessages((prev) =>
        prev.map((msg) =>
          msg.id === failedMsg.id ? { ...msg, ...response.data, status: 'sent' } : msg
        )
      )
      toast.success('Message sent!')
    } catch {
      setMessages((prev) =>
        prev.map((msg) => (msg.id === failedMsg.id ? { ...msg, status: 'error' } : msg))
      )
      toast.error('Retry failed. Please check connection.')
    }
  }

  return (
    <div className='flex min-h-0 min-w-0 flex-1 flex-col h-full max-h-full overflow-hidden'>
      {/* Header */}
      <div className='flex shrink-0 min-w-0 sm:items-center justify-between gap-3 py-3 border-b border-gray-200/80 dark:border-zinc-800 px-4 sm:px-5 bg-white/95 dark:bg-zinc-900/95 shadow-sm'>
        <div className='relative flex min-w-0 items-center gap-2 sm:gap-4'>
          <div className='relative shrink-0'>
            <div className='relative w-9 sm:w-12 h-9 sm:h-12'>
              <Avatar
                src={chatPartner.image}
                name={chatPartner.name}
                sizeClassName="w-9 sm:w-12 h-9 sm:h-12"
                textClassName="text-sm sm:text-base font-bold text-white"
              />
            </div>
            {/* Real-time online indicator dot */}
            {!chatId.startsWith('group--') && (
              <span
                className={`absolute bottom-0 right-0 block h-3 w-3 rounded-full ring-2 ring-white dark:ring-zinc-900 ${
                  isPartnerOnline ? 'bg-emerald-500' : 'bg-gray-300 dark:bg-zinc-600'
                }`}
                title={isPartnerOnline ? 'Online' : 'Offline'}
              />
            )}
          </div>
          <div className='flex min-w-0 flex-col leading-tight'>
            <div className='text-lg sm:text-xl flex items-center'>
              <span className='truncate text-gray-800 dark:text-gray-100 sm:mr-3 font-semibold'>
                {chatPartner.name}
              </span>
            </div>
            <div className='text-xs sm:text-sm text-gray-500 dark:text-gray-400 flex items-center gap-1.5'>
              {isTyping ? (
                <span className='text-indigo-600 dark:text-indigo-400 font-medium animate-pulse flex items-center gap-1'>
                  typing
                  <span className='inline-flex'>
                    <span className='animate-bounce'>.</span>
                    <span className='animate-bounce [animation-delay:0.2s]'>.</span>
                    <span className='animate-bounce [animation-delay:0.4s]'>.</span>
                  </span>
                </span>
              ) : isGroupChat ? (
                <span>{memberCount > 0 ? `${memberCount} members` : chatPartner.email}</span>
              ) : isPartnerOnline ? (
                <span className='text-emerald-600 dark:text-emerald-400 font-medium'>Online</span>
              ) : (
                <span>Offline</span>
              )}
            </div>
          </div>
        </div>

        {/* Header Action Buttons */}
        <div className='flex shrink-0 items-center gap-1 sm:gap-1.5'>
          {isGroupChat && group && (
            <button onClick={() => setIsGroupFeaturesOpen(true)} className='inline-flex h-9 w-9 items-center justify-center rounded-xl border border-transparent text-gray-500 transition-all duration-150 hover:border-indigo-100 hover:bg-indigo-50 hover:text-indigo-600 hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 dark:text-gray-300 dark:hover:border-indigo-400/20 dark:hover:bg-indigo-400/10 dark:hover:text-indigo-300' title='Group activity' aria-label='Group activity'><Sparkles size={18} /></button>
          )}
          {/* Group member management */}
          {isGroupChat && group && (
            <button onClick={() => setIsMembersManagerOpen(true)} className='p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-zinc-800 text-gray-500 dark:text-gray-300' title='Manage members' aria-label='Manage members'><Users size={18} /></button>
          )}
          {/* Group settings and member controls */}
          {isGroupChat && group && (
            <button onClick={() => setIsGroupSettingsOpen(true)} className='p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-zinc-800 text-gray-500 dark:text-gray-300' title='Group settings' aria-label='Group settings'>
              <SettingsIcon size={18} />
            </button>
          )}
          {/* Add Friends to Group Button - hidden when the group's policy
              restricts invitations, so members never hit a dead-end 403 */}
          {isGroupChat && group && memberInvitesAllowed(group, sessionId) && (
            <button
              onClick={() => setIsAddMembersModalOpen(true)}
              className='inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-gradient-to-b from-indigo-50 to-white px-3 py-2 text-xs font-semibold text-indigo-700 shadow-sm transition-all hover:-translate-y-px hover:border-indigo-300 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 dark:border-indigo-400/25 dark:from-indigo-500/15 dark:to-indigo-500/5 dark:text-indigo-300 dark:hover:border-indigo-300/40'
              title='Add friends to this group'
            >
              <UserPlus size={14} />
              <span className='hidden sm:inline'>Add Friends</span>
            </button>
          )}

          {/* Search Toggle Button & Input */}
          {isSearchOpen ? (
            <div className='flex min-w-0 items-center gap-2 rounded-xl border border-indigo-200/80 bg-white px-3 py-2 shadow-sm ring-1 ring-indigo-500/5 transition focus-within:border-indigo-400 focus-within:ring-4 focus-within:ring-indigo-500/10 dark:border-zinc-700 dark:bg-zinc-950 dark:focus-within:border-indigo-400'>
              <Search size={15} className='text-gray-400' />
              <input
                type='text'
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder='Search in chat...'
                aria-label='Search messages in this conversation'
                className='w-20 min-w-0 border-0 bg-transparent p-0 text-sm text-gray-800 outline-none ring-0 placeholder:text-gray-400 focus:border-0 focus:outline-none focus:ring-0 sm:w-48 dark:text-gray-100'
                autoFocus
              />
              <button
                onClick={() => {
                  setIsSearchOpen(false)
                  setSearchQuery('')
                }}
                className='inline-flex h-7 w-7 items-center justify-center rounded-lg text-gray-400 transition hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-zinc-800 dark:hover:text-gray-100'
                aria-label='Close chat search'
              >
                <X size={15} aria-hidden='true' />
              </button>
            </div>
          ) : (
            <button
              onClick={() => setIsSearchOpen(true)}
              className='inline-flex h-9 w-9 items-center justify-center rounded-xl border border-transparent text-gray-500 transition-all hover:border-indigo-100 hover:bg-indigo-50 hover:text-indigo-600 hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 dark:text-gray-400 dark:hover:border-indigo-400/20 dark:hover:bg-indigo-400/10 dark:hover:text-indigo-300'
              title='Search in conversation'
              aria-label='Search in conversation'
            >
              <Search size={18} aria-hidden='true' />
            </button>
          )}
        </div>
      </div>

      {isGroupChat && <PinnedMessagesBanner groupId={groupId} onJumpTo={jumpToPinnedMessage} />}
      {isGroupChat && (group?.settings?.disappearingMessagesSeconds || 0) > 0 && (
        <div role='status' className='mx-4 mt-2 flex items-center justify-center gap-2 rounded-xl border border-violet-200/70 bg-violet-50/80 px-3 py-2 text-center text-[11px] text-violet-700 dark:border-violet-400/15 dark:bg-violet-400/[0.06] dark:text-violet-200'>
          <TimerReset size={13} className='shrink-0' />
          <span>Disappearing messages are on. New messages disappear after {group!.settings!.disappearingMessagesSeconds! >= 86400 ? `${Math.round(group!.settings!.disappearingMessagesSeconds! / 86400)} day(s)` : `${Math.round(group!.settings!.disappearingMessagesSeconds! / 3600)} hour(s)`}.</span>
        </div>
      )}

      <div className='flex min-h-0 flex-1 flex-col overflow-hidden'>
      <Messages
        initialMessages={initialMessages}
        sessionId={sessionId}
        sessionImg={sessionImg}
        chatPartner={chatPartner}
        chatId={chatId}
        isPartnerTyping={isTyping}
        highlightQuery={searchQuery}
        messages={messages}
        setMessages={setMessages}
        onRetryMessage={handleRetryMessage}
        onReplyToMessage={(msg) => {
          if (msg.senderId !== 'system') setReplyingTo(msg)
        }}
      />
      </div>
      <ChatInput
        key={JSON.stringify([sessionId, chatId])}
        chatPartner={chatPartner.name}
        chatId={chatId}
        onSendMessage={handleSendMessage}
        beforePlaintextSend={beforePlaintextSend}
        replyingTo={replyingTo}
        onCancelReply={() => setReplyingTo(null)}
      />

      {isGroupChat && group && (
        <GroupSettingsModal
          isOpen={isGroupSettingsOpen}
          onClose={() => setIsGroupSettingsOpen(false)}
          group={group}
          sessionId={sessionId}
          onGroupUpdated={(updated) => { setGroup(updated); setExistingMemberIds(updated.memberIds); setMemberCount(updated.memberIds.length) }}
          onLeave={() => router.push('/dashboard/chats')}
        />
      )}

      {isGroupChat && group && (
        <GroupMembersManager
          isOpen={isMembersManagerOpen}
          onClose={() => setIsMembersManagerOpen(false)}
          group={group}
          sessionId={sessionId}
          onGroupUpdated={(updated) => {
            setGroup(updated)
            setExistingMemberIds(updated.memberIds)
            setMemberCount(updated.memberIds.length)
          }}
        />
      )}

      {isGroupChat && group && (
        <GroupFeaturesPanel
          sessionId={sessionId}
          isOpen={isGroupFeaturesOpen}
          onClose={() => setIsGroupFeaturesOpen(false)}
          groupId={groupId}
          isAdmin={resolveAdminIds(group).includes(sessionId)}
        />
      )}

      {/* Add Members to Group Modal */}
      {isGroupChat && (
        <AddGroupMembersModal
          isOpen={isAddMembersModalOpen}
          onClose={() => setIsAddMembersModalOpen(false)}
          groupId={groupId}
          groupName={chatPartner.name}
          existingMemberIds={existingMemberIds}
          onMembersAdded={(newMemberIds, updatedGroup) => {
            if (updatedGroup?.memberIds) {
              setGroup(updatedGroup)
              setExistingMemberIds(updatedGroup.memberIds)
              setMemberCount(updatedGroup.memberIds.length)
            } else {
              setExistingMemberIds((prev) => [...prev, ...newMemberIds])
              setMemberCount((prev) => prev + newMemberIds.length)
            }
          }}
        />
      )}
    </div>
  )
}

// This wrapper owns the mode decision. Never mount legacy history, actions,
// upload controls or offline replay while reserved/unknown. The experimental
// panel is explicitly separate and cannot dispatch legacy message actions.
function DirectConversation(props:ChatProps){
  const {chatId,sessionId,chatPartner,initialPolicy}=props
  const [status,setStatus]=useState<ChatEncryptionStatus|null>(null)
  const [unavailable,setUnavailable]=useState(false)
  const [experiment,setExperiment]=useState(false)
  const reserved=useRef(initialPolicy==="reserved")
  const requestSequence=useRef(0)
  const refresh=useCallback(async(signal?:AbortSignal)=>{
    const sequence=++requestSequence.current
    try{
      if(initialPolicy==="reserved")await rememberDirectPolicy(chatId,"reserved")
      const next=await fetchChatEncryptionStatus(chatId,signal)
      if(signal?.aborted||sequence!==requestSequence.current)return null
      if(next.mode==="reserved")reserved.current=true
      const safe=reserved.current?{...next,mode:"reserved" as const,experimentAvailable:false}:next
      setStatus(safe)
      setUnavailable(false)
      return safe
    }catch{
      if(!signal?.aborted&&sequence===requestSequence.current){
        // Explicit offline state may retain only an already verified reserved
        // pilot view. The child has a short-lived memory-only queue grant.
        // Online failures and unknown modes always fail closed.
        if(reserved.current&&!navigator.onLine){setStatus(previous=>previous?.mode==="reserved"&&previous.directPilot?previous:null)}
        else{setUnavailable(true);setStatus(null)}
      }
      return null
    }
  },[chatId,initialPolicy])
  useEffect(()=>{
    const controller=new AbortController()
    const update=()=>{if(document.visibilityState==="visible")void refresh(controller.signal)}
    void refresh(controller.signal)
    const timer=window.setInterval(update,30000)
    window.addEventListener("focus",update)
    window.addEventListener("online",update)
    document.addEventListener("visibilitychange",update)
    return ()=>{
      controller.abort()
      window.clearInterval(timer)
      window.removeEventListener("focus",update)
      window.removeEventListener("online",update)
      document.removeEventListener("visibilitychange",update)
    }
  },[refresh])
  const beforePlaintextSend=useCallback(async()=>{
    const next=await refresh()
    if(!next||reserved.current)throw new Error("Conversation security status blocks plaintext transmission.")
    requireLegacyMode(next)
  },[refresh])
  // A reserved pilot can mount only the isolated ciphertext composer.
  // If its flag or validated policy disappears, the existing latch still
  // blocks every legacy action and queued plaintext message.
  if(reserved.current&&status?.mode==="reserved"&&!unavailable&&status.directPilot)return <ExperimentalConversation key={JSON.stringify([chatId,status.directPilot.activationId])} accountId={sessionId} peerId={chatPartner.id} peerName={chatPartner.name} productionDirect={status.encryptionActive} directActivationId={status.directPilot.activationId}/>
  if(reserved.current||!status||unavailable)return <section className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center" aria-label="Conversation security status">
    {reserved.current&&<ReservedDraftNotice key={JSON.stringify([sessionId,chatId])} accountId={sessionId} peerId={chatPartner.id}/>}
    <p className="text-sm font-semibold">{reserved.current?"Conversation reserved for encryption":unavailable?"Conversation security status unavailable":"Checking conversation security"}</p>
    <p className="max-w-md text-xs text-gray-500 dark:text-gray-400">{reserved.current?"Plaintext messaging and legacy history are disabled here. Encrypted chat activation is not available.":"Messaging is paused until the current security status can be verified. Existing queued messages are retained."}</p>
    <button type="button" onClick={()=>void refresh()} className="min-h-[44px] rounded-xl border px-4 text-sm font-semibold">Check security status</button>
  </section>
  return <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-gray-200 bg-white px-4 py-2 text-xs dark:border-zinc-800 dark:bg-zinc-900" aria-label="Conversation encryption status">
      <span className="font-medium text-gray-600 dark:text-gray-300">Not end-to-end encrypted</span>
      {!status.experimentAvailable&&!experiment&&(status.directSetupAvailable?
        <Link href="/dashboard/security#encryption-devices-heading" className="font-semibold text-indigo-700 underline dark:text-indigo-300">Set up encrypted text</Link>:
        <Link href="/dashboard/security#message-encryption" className="font-semibold text-indigo-700 underline dark:text-indigo-300">Why?</Link>)}
      {(status.experimentAvailable||experiment)&&<div className="flex flex-wrap items-center gap-3">
        <Link href="/dashboard/security" className="font-medium text-indigo-600 dark:text-indigo-300">Prepare encryption</Link>
        <button type="button" onClick={()=>setExperiment(v=>!v)} className="min-h-[36px] rounded-lg border px-3 font-semibold">{experiment?"Return to legacy chat":"Open encrypted test conversation"}</button>
      </div>}
    </div>
    {experiment?(status.experimentAvailable?
      <ExperimentalConversation key={chatId} accountId={sessionId} peerId={chatPartner.id} peerName={chatPartner.name}/>:
      <section aria-label="Encrypted test mode unavailable" className="flex flex-1 items-center justify-center px-6 text-center text-sm">Encrypted test mode is unavailable. Messaging is paused; return to legacy chat explicitly if you intend to send plaintext.</section>):
      <LegacyChat {...props} beforePlaintextSend={beforePlaintextSend}/>}
  </div>
}

const Chat:FC<ChatProps>=props=>props.chatId.startsWith("group--")?<LegacyChat {...props}/>:<DirectConversation key={JSON.stringify([props.sessionId,props.chatId])} {...props}/>
export default Chat
