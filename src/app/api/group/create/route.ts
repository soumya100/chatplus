import {conversationPolicyKey} from "@/lib/e2ee/conversation-policy"
import {groupIdentityGuardKeys} from "@/lib/group-identity"
import { authOptions } from "@/lib/auth"
import { db } from "@/lib/db"
import { pusherServer } from "@/lib/pusher"
import { toPusherKey } from "@/lib/utils"
import { generateInitialsAvatar } from "@/lib/avatars"
import { getServerSession } from "next-auth"
import { nanoid } from "nanoid"
import { z } from "zod"

const createGroupSchema = z.object({
    name: z.string().trim().min(2, "Group name must be at least 2 characters").max(50),
    memberIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)).max(254).default([]),
    image: z.string().url().optional(),
    description: z.string().max(500).optional()
})

const defaultGroupSettings: GroupSettings = {
    onlyAdminsCanEditInfo: false,
    onlyAdminsCanAddMembers: false,
    onlyAdminsCanSendMessages: false,
    approvalRequired: false
}

const atomicCreateGroup = `
-- chatplus-create-group-v1
local members=cjson.decode(ARGV[2])
if #members<1 or #members>255 or #KEYS~=9+#members then return 0 end
if redis.call("EXISTS",KEYS[1],KEYS[2])>0 then return 0 end
for i=4,9 do if redis.call("EXISTS",KEYS[i])==1 then return 0 end end
local function validIndex(key)
  local kind=redis.call("TYPE",key).ok
  return kind=="none" or kind=="set"
end
if not validIndex(KEYS[3]) or redis.call("SISMEMBER",KEYS[3],ARGV[3])==1 then return 0 end
for i=1,#members do
  if not validIndex(KEYS[9+i]) or redis.call("SISMEMBER",KEYS[9+i],ARGV[3])==1 then return 0 end
end
redis.call("SET",KEYS[1],ARGV[1])
redis.call("SADD",KEYS[3],ARGV[3])
for i,id in ipairs(members) do
  redis.call("SADD",KEYS[2],id)
  redis.call("SADD",KEYS[9+i],ARGV[3])
end
return 1
`
export async function POST(req: Request) {
    try {
        const session = await getServerSession(authOptions)
        if (!session?.user?.id || session.user.mfaPending) {
            return Response.json({ message: "Unauthorized" }, { status: 401 })
        }

        const parseResult = createGroupSchema.safeParse(await req.json().catch(()=>null))
        if (!parseResult.success) {
            return Response.json(
                { message: parseResult.error.issues[0]?.message || "Invalid group payload" },
                { status: 400 }
            )
        }

        const { name, memberIds, image, description } = parseResult.data
        const groupId = nanoid(10)
        const allMemberIds = Array.from(new Set([session.user.id, ...memberIds]))
        const groupAvatar = image || generateInitialsAvatar(name, "#8b5cf6", "#ec4899")

        const newGroup: Group = {
            id: groupId,
            name: name.trim(),
            description: description?.trim(),
            creatorId: session.user.id,
            adminIds: [session.user.id],
            memberIds: allMemberIds,
            membershipGeneration:1,
            image: groupAvatar,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            settings: defaultGroupSettings
        }

        const committed=await db.eval(atomicCreateGroup,[`group:${groupId}`,`group:${groupId}:members`,"groups",conversationPolicyKey(`group--${groupId}`),...groupIdentityGuardKeys(groupId),...allMemberIds.map(id=>`user:${id}:groups`)],[JSON.stringify(newGroup),JSON.stringify(allMemberIds),groupId])
        if(Number(committed)!==1)return Response.json({message:"Group identity or index unavailable. Retry creation."},{status:409})

        await Promise.allSettled(allMemberIds.map((memberId) =>
            pusherServer.trigger(
                toPusherKey(`private-user:${memberId}:groups`),
                "new_group",
                newGroup
            )
        ))

        return Response.json({ success: true, group: newGroup }, { status: 201 })
    } catch (error) {
        console.error("Create group error:", error)
        return Response.json({ message: "Failed to create group" }, { status: 500 })
    }
}
