"use client"

import { FC, ReactNode } from 'react'
import { Toaster } from 'react-hot-toast'
import { SessionProvider } from 'next-auth/react'

interface ProviderProps {
  children: ReactNode
}

const Provider: FC<ProviderProps> = ({ children}) => {
  return <SessionProvider>
    <Toaster position={'top-center'} reverseOrder={false} />
    {children}
  </SessionProvider>
}

export default Provider