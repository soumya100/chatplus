'use client'

import { Button } from '@/common'
import { useAudioRecorder, useVideoNoteRecorder } from '@/hooks'
import { sameDraftFile, uploadMedia, type UploadedMediaResponse } from '@/lib/mediaUpload'
import axios from 'axios'
import { nanoid } from 'nanoid'
import {
  FileIcon,
  Film,
  Mic,
  Music,
  Paperclip,
  Reply,
  Send,
  Trash2,
  Video,
  X,
} from 'lucide-react'
import Image from 'next/image'
import {
  ChangeEvent,
  FC,
  KeyboardEvent,
  useEffect,
  useRef,
  useState,
} from 'react'
import toast from 'react-hot-toast'
import TextareaAutosize from 'react-textarea-autosize'

interface ChatInputProps {
  chatPartner: string
  chatId: string
  onSendMessage?: (text: string, mediaPayload?: any, requestId?: string) => Promise<void>
  replyingTo?: Message | null
  onCancelReply?: () => void
  beforePlaintextSend?: () => Promise<void>
}

interface PendingAttachment {
  file: File
  previewUrl: string
  fileType: 'image' | 'video' | 'audio' | 'file'
  // Keep a completed upload URL across a failed message-send attempt so retry
  // does not upload the same bytes again and create orphaned Blob objects.
  uploaded?: UploadedMediaResponse
}

const ChatInput: FC<ChatInputProps> = ({
  chatPartner,
  chatId,
  onSendMessage,
  replyingTo,
  onCancelReply,
  beforePlaintextSend,
}) => {
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [input, setInput] = useState<string>('')
  const [isLoading, setIsLoading] = useState<boolean>(false)
  const [pendingRequestId, setPendingRequestId] = useState<string | null>(null)
  const [attachment, setAttachment] = useState<PendingAttachment | null>(null)
  const submitting = useRef(false)
  const preview = attachment?.previewUrl
  useEffect(() => () => {
    if (preview) URL.revokeObjectURL(preview)
  }, [preview])
  const lastTypingSignal = useRef<number>(0)

  // Focus only after the sending state has committed. Focusing inside the
  // send handler happens while the textarea is still disabled and is ignored
  // by the browser.
  useEffect(() => {
    if (!isLoading) textAreaRef.current?.focus({ preventScroll: true })
  }, [isLoading])

  // Reset the idempotency key when the conversation/reply target changes.
  useEffect(() => {
    setPendingRequestId(null)
  }, [replyingTo, chatId])

  // Single Responsibility: Voice message recorder hook
  const audioRecorder = useAudioRecorder({
    onRecordingComplete: async (file: File, duration: number) => {
      setIsLoading(true)
      try {
        if (beforePlaintextSend) await beforePlaintextSend()
        const uploadRes = await uploadMedia(file, chatId)
        const mediaPayload = {
          mediaUrl: uploadRes.url,
          mediaType: 'audio' as const,
          fileName: uploadRes.fileName,
          fileSize: uploadRes.fileSize,
          duration,
        }

        if (onSendMessage) {
          await onSendMessage('', mediaPayload)
        } else {
          await axios.post('/api/message/send', {
            text: '',
            chatId,
            ...mediaPayload,
          })
        }
      } catch (err) {
        console.error('Failed to send voice message:', err)
        toast.error('Failed to send voice message')
      } finally {
        setIsLoading(false)
      }
    },
  })

  // Single Responsibility: Circular webcam video note recorder hook
  const videoNoteRecorder = useVideoNoteRecorder({
    maxDurationSeconds: 60,
    onRecordingComplete: async (file: File, duration: number) => {
      setIsLoading(true)
      try {
        if (beforePlaintextSend) await beforePlaintextSend()
        const uploadRes = await uploadMedia(file, chatId)
        const mediaPayload = {
          mediaUrl: uploadRes.url,
          mediaType: 'video-note' as const,
          fileName: uploadRes.fileName,
          fileSize: uploadRes.fileSize,
          duration,
        }

        if (onSendMessage) {
          await onSendMessage('', mediaPayload)
        } else {
          await axios.post('/api/message/send', {
            text: '',
            chatId,
            ...mediaPayload,
          })
        }
      } catch (err) {
        console.error('Failed to send video note:', err)
        toast.error('Failed to send video note')
      } finally {
        setIsLoading(false)
      }
    },
  })

  const handleInputChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    if (pendingRequestId) setPendingRequestId(null)
    setInput(e.target.value)

    const now = Date.now()
    if (now - lastTypingSignal.current > 2000 && e.target.value.trim().length > 0) {
      lastTypingSignal.current = now
      axios.post('/api/message/typing', { chatId, isTyping: true }).catch(() => {})
    }
  }

  const handleFileSelect = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    // Allow selecting the same file again after removing it or a failed send.
    e.currentTarget.value = ''
    if (!file || submitting.current || isLoading) return

    if (file.size > 30 * 1024 * 1024) {
      toast.error('File size cannot exceed 30MB')
      return
    }

    if (attachment?.uploaded) {
      submitting.current = true
      setIsLoading(true)
      try {
        if (await sameDraftFile(attachment.file, file)) {
          toast('Already uploaded. Send again to retry.')
          return
        }
      } catch {
        toast.error('Could not compare files. Remove the attachment before replacing it.')
        return
      } finally {
        submitting.current = false
        setIsLoading(false)
      }
    }

    const mimeType = (file.type || '').split(';')[0].trim().toLowerCase()
    let fileType: 'image' | 'video' | 'audio' | 'file' = 'file'
    if (mimeType.startsWith('image/')) fileType = 'image'
    else if (mimeType.startsWith('video/')) fileType = 'video'
    else if (mimeType.startsWith('audio/')) fileType = 'audio'

    if (pendingRequestId) setPendingRequestId(null)
    const previewUrl = URL.createObjectURL(file)

    setAttachment({
      file,
      previewUrl,
      fileType,
    })
  }

  const removeAttachment = () => {
    setAttachment(null)
    setPendingRequestId(null)
    if (fileInputRef.current) {
      fileInputRef.current.value = ''
    }
  }

  // Send Text or Attached File
  const sendMessage = async () => {
    const trimmed = input.trim()
    if ((!trimmed && !attachment) || submitting.current || isLoading) return
    submitting.current = true

    setIsLoading(true)
    const requestId = pendingRequestId || nanoid()
    setPendingRequestId(requestId)
    axios.post('/api/message/typing', { chatId, isTyping: false }).catch(() => {})

    try {
      if (beforePlaintextSend) await beforePlaintextSend()
      let savedBytes = 0
      let mediaPayload: {
        mediaUrl?: string
        mediaType?: 'image' | 'video' | 'audio' | 'video-note' | 'file'
        fileName?: string
        fileSize?: number
        replyTo?: {
          id: string
          senderName: string
          text?: string
          mediaType?: string
        }
      } = {}

      // Attach quote reply if active
      if (replyingTo) {
        mediaPayload.replyTo = {
          id: replyingTo.id,
          senderName: replyingTo.senderName || chatPartner,
          text: replyingTo.text,
          mediaType: replyingTo.mediaType,
        }
      }

      // Upload attachment if present via decoupled upload helper
      if (attachment) {
        const uploadRes = attachment.uploaded || await uploadMedia(attachment.file, chatId)
        savedBytes = uploadRes.fileSize - uploadRes.storedSize
        if (!attachment.uploaded) {
          setAttachment(previous => previous ? { ...previous, uploaded: uploadRes } : previous)
        }
        mediaPayload = {
          ...mediaPayload,
          mediaUrl: uploadRes.url,
          mediaType: uploadRes.mediaType,
          fileName: uploadRes.fileName,
          fileSize: uploadRes.fileSize,
        }
      }

      // Keep the draft and attachment until the server confirms acceptance.
      // Clearing before the request succeeds loses messages on offline/network/API
      // failures and makes safe manual retry impossible.
      if (onSendMessage) {
        await onSendMessage(trimmed, mediaPayload, requestId)
      } else {
        await axios.post('/api/message/send', {
          text: trimmed,
          chatId,
          ...mediaPayload,
          requestId,
        })
      }

      if (savedBytes > 0) toast.success(`Compression saved ${(savedBytes / 1024).toFixed(1)} KiB`)
      setInput('')
      setPendingRequestId(null)
      removeAttachment()
      if (replyingTo) onCancelReply?.()
    } catch (error: any) {
      toast.error(error?.response?.data || error?.message || 'Something went wrong. Please try later')
    } finally {
      submitting.current = false
      setIsLoading(false)
    }
  }

  const enterPress = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
    if (e.key === 'Escape' && replyingTo) {
      e.preventDefault()
      setPendingRequestId(null)
      onCancelReply?.()
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      sendMessage()
    }
  }

  return (
    <div className='shrink-0 border-t border-gray-200 dark:border-zinc-800 px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-4 sm:py-3 bg-white/90 dark:bg-zinc-900/90' aria-busy={isLoading}>
      {isLoading && <p role='status' aria-live='polite' className='mb-2 text-xs text-indigo-600 dark:text-indigo-400'>Working… Your draft will remain here if sending fails.</p>}

      {/* Pending attachment preview */}
      {attachment && (
        <div className='mb-2 flex items-center gap-3 p-2 rounded-lg bg-gray-50 dark:bg-zinc-800/80 border border-gray-200 dark:border-zinc-700 w-fit max-w-full sm:max-w-sm'>
          {attachment.fileType === 'image' && (
            <div className='relative h-12 w-12 rounded overflow-hidden'>
              <Image
                src={attachment.previewUrl}
                alt='Attachment preview'
                fill
                className='object-cover'
              />
            </div>
          )}
          {attachment.fileType === 'video' && (
            <div className='h-10 w-10 flex items-center justify-center rounded bg-indigo-100 dark:bg-indigo-900/50 text-indigo-600 dark:text-indigo-400'>
              <Film size={20} />
            </div>
          )}
          {attachment.fileType === 'audio' && (
            <div className='h-10 w-10 flex items-center justify-center rounded bg-emerald-100 dark:bg-emerald-900/50 text-emerald-600 dark:text-emerald-400'>
              <Music size={20} />
            </div>
          )}
          {attachment.fileType === 'file' && (
            <div className='h-10 w-10 flex items-center justify-center rounded bg-indigo-100 dark:bg-indigo-900/50 text-indigo-600 dark:text-indigo-400'>
              <FileIcon size={20} />
            </div>
          )}
          <div className='truncate text-xs text-gray-700 dark:text-gray-300 max-w-[12rem]'>
            <p className='font-medium truncate'>{attachment.file.name}</p>
            <p className='text-gray-400'>{(attachment.file.size / 1024).toFixed(1)} KB</p>
          </div>
          <button
            disabled={isLoading}
            onClick={removeAttachment}
            className='p-1 rounded-full text-gray-400 hover:text-gray-600 dark:hover:text-gray-200'
            aria-label='Remove attachment'
          >
            <X size={16} aria-hidden='true' />
          </button>
        </div>
      )}

      {/* Quoted Message Reply Preview Banner */}
      {replyingTo && (
        <div className='mb-2 flex items-center justify-between bg-indigo-50 dark:bg-zinc-800/90 border border-indigo-200 dark:border-zinc-700 px-3 py-2 rounded-lg text-xs shadow-2xs'>
          <div className='flex items-center gap-2 min-w-0 flex-1 mr-2'>
            <div className='p-1 rounded-md bg-indigo-600 text-white shrink-0'>
              <Reply size={12} aria-hidden='true' />
            </div>
            <div className='min-w-0 flex-1'>
              <p className='font-semibold text-indigo-600 dark:text-indigo-400 truncate'>
                Replying to {replyingTo.senderName || chatPartner}
              </p>
              <p className='truncate text-gray-600 dark:text-gray-300 text-[11px]'>
                {replyingTo.text || (replyingTo.mediaType ? `[${replyingTo.mediaType}]` : 'Message')}
              </p>
            </div>
          </div>
          <button
            type='button'
            onClick={() => { setPendingRequestId(null); onCancelReply?.() }}
            className='p-1 rounded-full text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 shrink-0'
            title='Cancel reply (Esc)'
            aria-label='Cancel reply'
          >
            <X size={15} aria-hidden='true' />
          </button>
        </div>
      )}

      {/* Voice Recording Active Bar */}
      {audioRecorder.isRecording ? (
        <div
          role='status'
          aria-live='polite'
          className='flex items-center justify-between bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 rounded-lg px-4 py-2.5 shadow-sm'
        >
          <div className='flex items-center gap-3'>
            <span className='relative flex h-3 w-3' aria-hidden='true'>
              <span className='animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75'></span>
              <span className='relative inline-flex rounded-full h-3 w-3 bg-red-500'></span>
            </span>
            <span className='text-xs font-mono font-bold text-red-600 dark:text-red-400'>
              {audioRecorder.formattedDuration}
            </span>
            <span className='text-xs text-gray-600 dark:text-gray-300'>
              Recording voice message...
            </span>
          </div>
          <div className='flex items-center gap-2'>
            <button
              type='button'
              onClick={audioRecorder.cancelRecording}
              className='p-1.5 rounded-full text-gray-400 hover:text-red-600 hover:bg-red-100 dark:hover:bg-red-900/40 transition'
              title='Cancel recording'
              aria-label='Cancel voice recording'
            >
              <Trash2 size={18} aria-hidden='true' />
            </button>
            <Button
              onClick={audioRecorder.stopRecording}
              isLoading={isLoading}
              size='sm'
              className='h-8 px-3.5 bg-red-600 hover:bg-red-700 text-white flex items-center gap-1.5'
              aria-label='Send voice message'
            >
              <Send size={14} aria-hidden='true' />
              <span>Send</span>
            </Button>
          </div>
        </div>
      ) : (
        /* Regular Chat Input Bar */
        <div className='relative flex-1 overflow-hidden rounded-2xl bg-white dark:bg-zinc-900 shadow-sm ring-1 ring-inset ring-gray-300 dark:ring-zinc-700 focus-within:ring-2 focus-within:ring-inset focus-within:ring-indigo-600'>
          <label htmlFor='chat-message-input' className='sr-only'>
            Message {chatPartner}
          </label>
          <TextareaAutosize
            id='chat-message-input'
            name='message'
            onKeyDown={enterPress}
            ref={textAreaRef}
            rows={1}
            maxRows={6}
            value={input}
            onChange={handleInputChange}
            disabled={isLoading}
            placeholder={`Message ${chatPartner}...`}
            aria-label={`Message ${chatPartner}`}
            className='block w-full resize-none border-0 bg-transparent text-gray-900 dark:text-gray-100 placeholder:text-gray-400 focus:ring-0 text-base sm:text-sm leading-6 py-2.5 px-3 sm:pl-4 sm:pr-48 outline-none'
          />

          <div className='flex items-center justify-end gap-2 px-2 pb-2 sm:absolute sm:right-2 sm:bottom-1.5 sm:gap-1 sm:p-0'>
            {/* Hidden File Input */}
            <input
              type='file'
              ref={fileInputRef}
              onChange={handleFileSelect}
              disabled={isLoading}
              className='hidden'
              accept='image/png,image/jpeg,image/gif,image/webp,video/*,audio/*,.pdf,.doc,.docx,.txt,.zip'
              aria-label='Upload attachment'
            />

            {/* Attachment Button */}
            <button
              type='button'
              onClick={() => fileInputRef.current?.click()}
              disabled={isLoading}
              className='p-2.5 sm:p-1.5 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 rounded-md hover:bg-gray-100 dark:hover:bg-zinc-800 transition-colors'
              title='Attach image, video, audio or document'
              aria-label='Attach file, image or document'
            >
              <Paperclip size={18} aria-hidden='true' />
            </button>

            {/* Video Note Button */}
            <button
              type='button'
              onClick={videoNoteRecorder.openModal}
              disabled={isLoading}
              className='p-2.5 sm:p-1.5 text-gray-400 hover:text-indigo-600 dark:hover:text-indigo-400 rounded-md hover:bg-gray-100 dark:hover:bg-zinc-800 transition-colors'
              title='Record circular video message'
              aria-label='Record video message'
            >
              <Video size={18} aria-hidden='true' />
            </button>

            {/* Voice Message Button */}
            <button
              type='button'
              onClick={audioRecorder.startRecording}
              disabled={isLoading}
              className='p-2.5 sm:p-1.5 text-gray-400 hover:text-indigo-600 dark:hover:text-indigo-400 rounded-md hover:bg-gray-100 dark:hover:bg-zinc-800 transition-colors'
              title='Record voice note'
              aria-label='Record voice message'
            >
              <Mic size={18} aria-hidden='true' />
            </button>

            {/* Send Button */}
            <Button
              onClick={sendMessage}
              type='submit'
              isLoading={isLoading}
              size='sm'
              className='h-8 px-3'
              aria-label='Send message'
            >
              Send
            </Button>
          </div>
        </div>
      )}

      {/* Circular Video Note Modal */}
      {videoNoteRecorder.isOpen && (
        <div
          role='dialog'
          aria-modal='true'
          aria-labelledby='video-note-heading'
          className='fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4'
        >
          <div className='relative flex flex-col items-center bg-zinc-900 border border-zinc-800 rounded-2xl p-6 shadow-2xl max-w-sm w-full text-white'>
            {/* Close button */}
            <button
              type='button'
              onClick={videoNoteRecorder.closeModal}
              className='absolute top-3 right-3 text-zinc-400 hover:text-white p-1 rounded-full'
              aria-label='Close video message modal'
            >
              <X size={20} aria-hidden='true' />
            </button>

            <h3 id='video-note-heading' className='text-base font-semibold mb-3'>
              Video Message
            </h3>

            {/* Circular Video Preview */}
            <div className='relative w-56 h-56 rounded-full overflow-hidden border-4 border-indigo-500 shadow-xl bg-black flex items-center justify-center mb-4'>
              <video
                ref={videoNoteRecorder.videoPreviewRef}
                autoPlay
                playsInline
                muted
                className='w-full h-full object-cover scale-x-[-1]'
              />
              {videoNoteRecorder.isRecording && (
                <div className='absolute inset-0 rounded-full border-4 border-red-500 animate-pulse pointer-events-none' />
              )}
            </div>

            {/* Status / Timer */}
            <div className='mb-4 text-center'>
              {videoNoteRecorder.isRecording ? (
                <div className='inline-flex items-center gap-2 bg-red-600/20 text-red-400 border border-red-500/30 px-3 py-1 rounded-full text-xs font-mono font-semibold'>
                  <span className='h-2 w-2 rounded-full bg-red-500 animate-ping' />
                  {videoNoteRecorder.formattedDuration} / 1:00
                </div>
              ) : (
                <p className='text-xs text-zinc-400'>
                  Click record to create a circular video note
                </p>
              )}
            </div>

            {/* Action buttons */}
            <div className='flex items-center gap-3 w-full justify-center'>
              {!videoNoteRecorder.isRecording ? (
                <Button
                  onClick={videoNoteRecorder.startRecording}
                  className='bg-red-600 hover:bg-red-700 text-white px-6'
                  aria-label='Start video recording'
                >
                  Start Recording
                </Button>
              ) : (
                <>
                  <button
                    type='button'
                    onClick={videoNoteRecorder.closeModal}
                    className='px-4 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-sm font-medium text-zinc-300'
                    aria-label='Cancel video recording'
                  >
                    Cancel
                  </button>
                  <Button
                    onClick={videoNoteRecorder.stopRecording}
                    isLoading={isLoading}
                    className='bg-indigo-600 hover:bg-indigo-700 text-white px-5'
                    aria-label='Send video note'
                  >
                    <Send size={15} className='mr-1.5' aria-hidden='true' />
                    Send Note
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default ChatInput
