import { authOptions } from "@/lib/auth"
import { db } from "@/lib/db"
import { getServerSession } from "next-auth"

export const dynamic = "force-dynamic"

export async function GET() {
  const session = await getServerSession(authOptions)
  const userId = session?.user?.id
  if (!userId) return Response.json({ message: "Unauthorized" }, { status: 401 })

  const raw = await db.get(`user:${userId}`) as string | User | null
  if (!raw) return Response.json({ message: "Account not found" }, { status: 404 })
  const user = (typeof raw === "string" ? JSON.parse(raw) : raw) as User
  return Response.json({
    enabled: Boolean(user.auth?.totp?.enabled),
    configuredAt: user.auth?.totp?.enabledAt || null,
  })
}
