"use client"
import MobileChatLayout from '@/common/MobileChatLayout'
import { FC, ReactNode, useEffect, useRef, useState } from 'react'
import DashboardLayout from './DashBoardLayout'
import AvatarModal from './AvatarModal'

interface DashBoardLayoutIndexProps {
  children: ReactNode
  profileImage: string,
  profileName: string,
  profileEmail: string,
  sessionId: string,
  unseenFriendRequests: number,
  friends: User[],
  initialUnreadCounts?: Record<string, number>
  isSuperAdmin?: boolean
}

const DashBoardLayoutIndex: FC<DashBoardLayoutIndexProps> = ({ 
  children, 
  friends, 
  profileEmail, 
  profileImage, 
  profileName, 
  sessionId, 
  unseenFriendRequests,
  initialUnreadCounts = {},
  isSuperAdmin = false
}) => {
  const [openAddFriendModal, setopenAddFriendModal] = useState(false)
  const [openAvatarModal, setOpenAvatarModal] = useState(false)
  const [currentAvatar, setCurrentAvatar] = useState(profileImage)

  const shell = useRef<HTMLDivElement>(null)

  // Mobile keyboards can shrink only the visual viewport. Leave pinch zoom alone.
  useEffect(() => {
    const viewport = window.visualViewport
    const root = shell.current
    if (!viewport || !root) return
    const resize = () => {
      const fit = viewport.scale === 1 && window.innerWidth < 768
      root.style.height = fit ? viewport.height + 'px' : ''
      root.style.top = fit ? viewport.offsetTop + 'px' : ''
    }
    resize()
    viewport.addEventListener('resize', resize)
    viewport.addEventListener('scroll', resize)
    window.addEventListener('resize', resize)
    return () => {
      viewport.removeEventListener('resize', resize)
      viewport.removeEventListener('scroll', resize)
      window.removeEventListener('resize', resize)
    }
  }, [])

  // handle modal open
  const handleModalStateOpen = () => {
    setopenAddFriendModal(true)
  }

  // handle modal close
  const handleModalStateClose = () => {
    setopenAddFriendModal(false)
  }

  const handleOpenAvatarModal = () => {
    setOpenAvatarModal(true)
  }

  return (
    <div 
      ref={shell}
      className='fixed inset-x-0 top-0 w-full flex flex-col md:flex-row h-[100dvh] min-h-0 overflow-hidden bg-white dark:bg-zinc-950 text-gray-900 dark:text-gray-100'
    >
      <header className="shrink-0 md:hidden">
        <MobileChatLayout 
          profileImage={currentAvatar}
          profileName={profileName}
          profileEmail={profileEmail}
          sessionId={sessionId}
          unseenFriendRequests={+unseenFriendRequests}
          friends={friends}
          handleModalStateOpen={handleModalStateOpen}
          openAddFriendModal={openAddFriendModal}
          initialUnreadCounts={initialUnreadCounts}
          isSuperAdmin={isSuperAdmin}
          onOpenAvatarModal={handleOpenAvatarModal}
        />
      </header>
      <DashboardLayout 
        profileImage={currentAvatar}
        profileName={profileName}
        profileEmail={profileEmail}
        sessionId={sessionId}
        unseenFriendRequests={+unseenFriendRequests}
        friends={friends}
        openAddFriendModal={openAddFriendModal}
        handleModalStateOpen={handleModalStateOpen}
        handleModalStateClose={setopenAddFriendModal}
        handleCloseButtonModal={handleModalStateClose}
        initialUnreadCounts={initialUnreadCounts}
        isSuperAdmin={isSuperAdmin}
        onOpenAvatarModal={handleOpenAvatarModal}
      />
      <div className='h-full min-h-0 min-w-0 flex-1 w-full overflow-y-auto overscroll-contain bg-gray-50/50 dark:bg-zinc-950'>
        {children}
      </div>

      {/* Avatar Customization Modal */}
      <AvatarModal
        isOpen={openAvatarModal}
        onClose={() => setOpenAvatarModal(false)}
        currentImage={currentAvatar}
        userName={profileName}
        userEmail={profileEmail}
        onAvatarUpdated={(newImage) => setCurrentAvatar(newImage)}
      />
    </div>
  )
}

export default DashBoardLayoutIndex
