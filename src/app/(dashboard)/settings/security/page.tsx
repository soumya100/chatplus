import { authOptions } from "@/lib/auth"
import { getServerSession } from "next-auth"
import { redirect } from "next/navigation"
import Link from "next/link"
import AuthenticatorSettings from "@/components/security/AuthenticatorSettings"

export const metadata = {
  title: "Security & Login",
  description: "Manage your Chat+ authenticator and two-step verification settings.",
}

export default async function SecuritySettingsPage() {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) redirect("/login")
  return (
    <main className="min-h-screen bg-slate-950 px-4 py-10 sm:px-6">
      <div className="mx-auto max-w-2xl">
        <Link href="/dashboard" className="mb-6 inline-flex text-sm text-indigo-300 hover:text-indigo-200">← Back to chats</Link>
        <AuthenticatorSettings />
      </div>
    </main>
  )
}
