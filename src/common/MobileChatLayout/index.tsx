'use client'
import { FC, Fragment, useEffect, useState } from 'react'
import { Dialog, Transition } from '@headlessui/react'
import { Camera, Menu, MessageCircleCode, UserPlus, X, Network, ShieldCheck, KeyRound, Sparkles } from 'lucide-react'
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import Button from '../Button';
import SignOutButton from '../SignoutButton';
import ThemeToggle from '../ThemeToggle';
import Avatar from '../Avatar';
import FriendRequestsSideBarOption from '@/components/FriendRequestSideBarOption';
import ChatList from '@/components/dashboardLayout/ChatList';

interface MobileChatLayoutProps {
  profileImage: string,
  profileName: string,
  profileEmail: string,
  sessionId: string,
  unseenFriendRequests: number,
  friends: User[],
  handleModalStateOpen(): void,
  openAddFriendModal: boolean,
  initialUnreadCounts?: Record<string, number>,
  isSuperAdmin?: boolean,
  onOpenAvatarModal?: () => void
}

const MobileChatLayout: FC<MobileChatLayoutProps> = ({friends,profileEmail, profileImage, profileName, 
  sessionId, unseenFriendRequests, handleModalStateOpen,openAddFriendModal, initialUnreadCounts = {}, isSuperAdmin = false, onOpenAvatarModal }) => {
  const [open, setOpen] = useState<boolean>(false);
  const pathname = usePathname();
  const isAIActive = pathname === '/dashboard/ai' || pathname.startsWith('/dashboard/ai/');

  useEffect(()=>{
    setOpen(false)
  },[openAddFriendModal, pathname])
  return <div className='fixed bg-zinc-50 border-b border-zinc-200 top-0 inset-x-0 py-2 px-4'>
    <div className='w-full flex justify-between items-center'>
      <Link href={`/dashboard`} className='flex h-14 shrink-0 items-center gap-5'>
        <MessageCircleCode size={40} color='black' />
        <h1 className='!text-3xl font-bold !text-slate-700'>
          Chat+
        </h1>
      </Link>
      <Button onClick={() => setOpen(true)} aria-expanded={open} aria-haspopup="dialog" className='gap-4'>
        Menu <Menu className='h-6 w-6' />
      </Button>
    </div>
    <Transition.Root show={open} as={Fragment}>
      <Dialog as="div" className="relative z-50" onClose={setOpen}>
        <Transition.Child
          as={Fragment}
          enter="ease-in-out duration-500"
          enterFrom="opacity-0"
          enterTo="opacity-100"
          leave="ease-in-out duration-500"
          leaveFrom="opacity-100"
          leaveTo="opacity-0"
        >
          <div className="fixed inset-0 bg-gray-500 bg-opacity-75 transition-opacity" />
        </Transition.Child>

        <div className="fixed inset-0 overflow-hidden">
          <div className="absolute inset-0 overflow-hidden">
            <div className="pointer-events-none fixed inset-y-0 right-0 flex max-w-full pl-10">
              <Transition.Child
                as={Fragment}
                enter="transform transition ease-in-out duration-500 sm:duration-700"
                enterFrom="translate-x-full"
                enterTo="translate-x-0"
                leave="transform transition ease-in-out duration-500 sm:duration-700"
                leaveFrom="translate-x-0"
                leaveTo="translate-x-full"
              >
                <Dialog.Panel className="pointer-events-auto relative w-screen max-w-md">
                  <Transition.Child
                    as={Fragment}
                    enter="ease-in-out duration-500"
                    enterFrom="opacity-0"
                    enterTo="opacity-100"
                    leave="ease-in-out duration-500"
                    leaveFrom="opacity-100"
                    leaveTo="opacity-0"
                  >
                    <div className="absolute left-0 top-0 -ml-8 flex pr-2 pt-4 sm:-ml-10 sm:pr-4">
                      <button
                        type="button"
                        className="relative rounded-md text-gray-300 hover:text-white focus:outline-none focus:ring-2 focus:ring-white"
                        onClick={() => setOpen(false)}
                      >
                        <span className="absolute -inset-2.5" />
                        <span className="sr-only">Close panel</span>
                        <X className="h-6 w-6" aria-hidden="true" />
                      </button>
                    </div>
                  </Transition.Child>
                  <div className="flex h-full flex-col overflow-y-auto overscroll-contain bg-white py-6 shadow-xl dark:bg-zinc-900">
                    <div className="px-4 sm:px-6">
                      <Dialog.Title className="text-base font-semibold leading-6 text-gray-900 dark:text-gray-100">
                        Navigation Menu
                      </Dialog.Title>
                    </div>
                    <div className="relative mt-6 flex-1 px-4 sm:px-6">
                      <nav aria-label="Mobile navigation" className="flex flex-1 flex-col w-full justify-between h-full">
                        <ul role='list' className='flex flex-1 flex-col gap-y-7'>
                          <li>
                            <div className="text-xs font-semibold leading-6 text-gray-400 dark:text-zinc-500">
                              Overview
                            </div>
                            <ul role='list' className='mt-2 space-y-1'>
                              <li>
                                <Link
                                  href="/dashboard/ai"
                                  aria-current={isAIActive ? 'page' : undefined}
                                  onClick={() => setOpen(false)}
                                  className={`flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${isAIActive ? 'bg-indigo-50 font-semibold text-indigo-700 ring-1 ring-inset ring-indigo-200 dark:bg-indigo-400/10 dark:text-indigo-300 dark:ring-indigo-400/20' : 'text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-zinc-800'}`}
                                >
                                  <Sparkles size={16} aria-hidden="true" />
                                  <span>AI Assistant</span>
                                </Link>
                              </li>
                              <li><Link href="/dashboard/communities" onClick={() => setOpen(false)} className="flex items-center gap-3 rounded-lg px-3 py-2 text-sm text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-zinc-800"><Network size={15}/> Communities</Link></li>
                              <li><Link href="/dashboard/security" onClick={() => setOpen(false)} className="flex items-center gap-3 rounded-lg px-3 py-2 text-sm text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-zinc-800"><KeyRound size={15}/> Security &amp; Login</Link></li>
                              {isSuperAdmin && <li><Link href="/dashboard/superadmin" onClick={() => setOpen(false)} className="flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-semibold text-indigo-700 hover:bg-indigo-50 dark:text-indigo-300 dark:hover:bg-indigo-400/10"><ShieldCheck size={15}/> SuperAdmin</Link></li>}
                              <li>
                                <Button onClick={handleModalStateOpen} className='flex gap-4 items-center w-full'>
                                  <UserPlus size={15} />
                                  <p>Add Friend</p>
                                </Button>
                              </li>
                            </ul>
                          </li>
                          <li>
                            {friends && friends.length !== 0 && <div className="mb-2 text-xs font-semibold leading-6 text-gray-400 dark:text-zinc-500">Your Chats</div>}
                            <ChatList friends={friends} sessionId={sessionId} initialUnreadCounts={initialUnreadCounts} />
                          </li>

                          {/* friend request options */}
                          <li>
                            <FriendRequestsSideBarOption initialUnseenFriendRequests={unseenFriendRequests} sessionId={sessionId} />
                          </li>
                          {/* your profile section */}
                          <li className="-mx-6 mt-auto flex items-center w-full justify-between">
                            <div className="flex flex-1 items-center justify-between px-6 py-3 text-sm font-semibold leading-6 text-gray-900 dark:text-gray-100 w-full">
                              <button
                                type="button"
                                onClick={() => {
                                  setOpen(false)
                                  onOpenAvatarModal?.()
                                }}
                                className="relative group shrink-0 rounded-full focus:outline-none cursor-pointer"
                                title="Click to customize avatar"
                              >
                                <Avatar
                                  src={profileImage}
                                  name={profileName}
                                  sizeClassName="w-8 h-8"
                                  className="ring-2 ring-transparent group-hover:ring-indigo-500 transition shadow-sm"
                                />
                                <div className="absolute inset-0 bg-black/50 rounded-full opacity-0 group-hover:opacity-100 transition flex items-center justify-center text-white">
                                  <Camera className="w-3 h-3 text-white" />
                                </div>
                              </button>
                              <span className='sr-only'>
                                Your profile
                              </span>
                              <div 
                                onClick={() => {
                                  setOpen(false)
                                  onOpenAvatarModal?.()
                                }}
                                className="flex flex-col truncate cursor-pointer hover:opacity-80 transition ml-2"
                                title="Click to customize avatar"
                              >
                                <span aria-hidden className="truncate text-sm font-medium text-gray-800 dark:text-gray-200">{profileName}</span>
                                <span className='text-xs text-zinc-400 truncate' aria-hidden>{profileEmail}</span>
                              </div>
                              <div className="flex items-center gap-1 ml-auto">
                                <ThemeToggle />
                                <SignOutButton className='h-full aspect-square' />
                              </div>
                            </div>
                          </li>
                        </ul>
                      </nav>
                    </div>
                  </div>
                </Dialog.Panel>
              </Transition.Child>
            </div>
          </div>
        </div>
      </Dialog>
    </Transition.Root>
  </div>
}

export default MobileChatLayout