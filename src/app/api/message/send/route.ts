import { createHash } from "node:crypto"
import { getDirectChatAuthorization, directChatAuthorizationCurrent, getGroupMutationAuthorization, groupMutationAuthorizationCurrent, groupRosterFingerprint, type DirectChatAuthorization, type GroupMutationAuthorization } from "@/lib/chat-access"
import { isLegacyBlobUrl, legacyMediaStateKey, legacyMediaOwnerBinding } from "@/lib/legacy-media-state"
import { conversationPolicyKey, PLAINTEXT_POLICY_ERROR } from "@/lib/e2ee/conversation-policy"
import { fetchRedis } from "@/helpers/redis"
import { authOptions } from "@/lib/auth"
import { db } from "@/lib/db"
import { resolveAdminIds, groupMembershipGeneration } from "@/lib/group"
import { groupPreferencesKey, groupPreferencesOrDefault } from "@/lib/group-preferences"
import { getServerSession } from "next-auth"
import { nanoid } from 'nanoid'
import { messageValidator } from "@/lib/validations/message"
import { toPusherKey } from "@/lib/utils"
import { pusherServer } from "@/lib/pusher"
import { rateLimit } from "@/lib/ratelimit"
import { z } from "zod"
import { legacyUploadScopeSchema } from "@/lib/e2ee/legacy-upload-contract"

const sendMessagePayloadValidator = z.object({
    text: z.string().max(2000).default(''),
    chatId: z.string().min(1).max(256),
    expectedSenderId: z.string().min(1).max(128).optional(),
    requestId: z.string().min(8).max(128).optional(),
    mediaUrl: z.string().optional(),
    forwardedFrom: z.object({chatId:z.string().min(1).max(256),messageId:z.string().min(1).max(128)}).strict().optional(),
    mediaType: z.enum(['image', 'file', 'video', 'audio', 'video-note']).optional(),
    fileName: z.string().optional(),
    fileSize: z.number().optional(),
    duration: z.number().optional(),
    replyTo: z.object({
        id: z.string(),
        senderName: z.string(),
        text: z.string().optional(),
        mediaType: z.string().optional()
    }).optional()
}).refine(data => data.text.trim().length > 0 || Boolean(data.mediaUrl), {
    message: 'Message must contain either text or an attachment'
})

 
const atomicPersistMessage = `
-- chat-message-idempotency-v1
-- Last key is the durable encryption policy; penultimate key is media state.
if redis.call("EXISTS", KEYS[#KEYS]) == 1 then return {-2, ""} end
local sourceExtra=0
if ARGV[10]=="forward" then
  if ARGV[19]=="direct" then sourceExtra=7
  elseif ARGV[19]=="group" then sourceExtra=5
  else return {-4,""} end
end
local directExtra=0
if ARGV[14]=="direct" then
  local base=#KEYS-6-sourceExtra
  if redis.call("SISMEMBER",KEYS[base],ARGV[16])~=1 or redis.call("SISMEMBER",KEYS[base+1],ARGV[15])~=1 then return {-7,""} end
  local generation=redis.call("GET",KEYS[base+2])
  if (generation or "")~=ARGV[17] then return {-7,""} end
  local okA,a=pcall(cjson.decode,redis.call("GET",KEYS[base+3]) or "")
  local okB,b=pcall(cjson.decode,redis.call("GET",KEYS[base+4]) or "")
  if not okA or not okB or type(a)~="table" or type(b)~="table" or a.id~=ARGV[15] or b.id~=ARGV[16] or (a.suspendedAt~=nil and a.suspendedAt~=cjson.null) or (b.suspendedAt~=nil and b.suspendedAt~=cjson.null) then return {-7,""} end
  directExtra=5
end
-- chatplus-group-send-snapshot-v1
local groupExtra=0
if ARGV[14]=="member" or ARGV[14]=="admin" then
  groupExtra=3
  local base=#KEYS-4-sourceExtra
  local actor=ARGV[15]
  if redis.call("GET",KEYS[base])~=ARGV[22] then return {-6,""} end
  local okA,account=pcall(cjson.decode,redis.call("GET",KEYS[base+2]) or "")
  if not okA or type(account)~="table" or account.id~=actor or (account.suspendedAt~=nil and account.suspendedAt~=cjson.null) then return {-6,""} end
  local isMember=redis.call("SISMEMBER",KEYS[base+1],actor)
  if ARGV[14]=="member" then
    if isMember~=1 then return {-6,""} end
  elseif not ARGV[24] or ARGV[24]=="" or account.email~=ARGV[24] then return {-6,""} end
  local okR,roster=pcall(cjson.decode,ARGV[23] or "")
  if not okR or type(roster)~="table" or redis.call("SCARD",KEYS[base+1])~=#roster then return {-6,""} end
  local seen={}
  for _,id in ipairs(roster) do
    if type(id)~="string" or seen[id] or redis.call("SISMEMBER",KEYS[base+1],id)~=1 then return {-6,""} end
    seen[id]=true
  end
  if ARGV[18]~="probe" and base-7~=#roster-isMember then return {-6,""} end
end
local existing = redis.call("GET", KEYS[1])
if existing then
  local previousFingerprint = redis.call("GET", KEYS[2])
  if previousFingerprint and previousFingerprint ~= ARGV[6] then return { -1, existing } end
  return { 0, existing }
end
if ARGV[18]=="probe" then return {-8,""} end
local extra=0
if ARGV[10]=="reject" then return {-4,""} end
if ARGV[10]=="owner" then
  local owner=redis.call("GET",KEYS[#KEYS-1]..":owner")
  if not owner then return {-5,""} end
  if owner~=ARGV[11] then return {-4,""} end
elseif ARGV[10]=="forward" then
  extra=sourceExtra
  local base=#KEYS-1-sourceExtra
  local actor=ARGV[15]
  if not actor or actor=="" or redis.call("EXISTS",KEYS[base+1])==1 then return {-4,""} end
  if ARGV[19]=="direct" then
    local peer=ARGV[12]
    if actor==peer or redis.call("SISMEMBER",KEYS[base+2],peer)~=1 or redis.call("SISMEMBER",KEYS[base+3],actor)~=1 then return {-4,""} end
    if (redis.call("GET",KEYS[base+4]) or "")~=ARGV[20] then return {-4,""} end
    local okA,a=pcall(cjson.decode,redis.call("GET",KEYS[base+5]) or "")
    local okB,b=pcall(cjson.decode,redis.call("GET",KEYS[base+6]) or "")
    if not okA or not okB or type(a)~="table" or type(b)~="table" or a.id~=actor or b.id~=peer or (a.suspendedAt~=nil and a.suspendedAt~=cjson.null) or (b.suspendedAt~=nil and b.suspendedAt~=cjson.null) then return {-4,""} end
  else
    if redis.call("SISMEMBER",KEYS[base+2],actor)~=1 then return {-4,""} end
    local okG,g=pcall(cjson.decode,redis.call("GET",KEYS[base+3]) or "")
    if not okG or type(g)~="table" or "group--"..(g.id or "")~=ARGV[21] then return {-4,""} end
    local epoch=g.membershipGeneration
    if epoch==nil then epoch=0 end
    if type(epoch)~="number" or epoch<0 or epoch>9007199254740991 or epoch%1~=0 or epoch~=tonumber(ARGV[20] or "0") then return {-4,""} end
    local okA,a=pcall(cjson.decode,redis.call("GET",KEYS[base+4]) or "")
    if not okA or type(a)~="table" or a.id~=actor or (a.suspendedAt~=nil and a.suspendedAt~=cjson.null) then return {-4,""} end
  end
  if not redis.call("ZSCORE",KEYS[base],ARGV[11]) then return {-4,""} end
  local ok,source=pcall(cjson.decode,ARGV[11])
  local clock=redis.call("TIME")
  local now=tonumber(clock[1])*1000+math.floor(tonumber(clock[2])/1000)
  if not ok or type(source)~="table" or source.isDeleted or source.senderId=="system" or source.id~=ARGV[13] or source.mediaUrl~=ARGV[8] or (source.expiresAt~=nil and source.expiresAt~=cjson.null and (type(source.expiresAt)~="number" or source.expiresAt<=now)) then return {-4,""} end
  if ARGV[19]=="direct" then
    local peer=ARGV[12]
    if not ((source.senderId==actor and source.receiverId==peer) or (source.senderId==peer and source.receiverId==actor)) then return {-4,""} end
  elseif source.receiverId~=ARGV[21] then return {-4,""} end
end
if ARGV[9]=="1" then
  local mediaState=redis.call("GET",KEYS[#KEYS-1])
  if mediaState and mediaState~="attached" then return {-3,""} end
  local message=cjson.decode(ARGV[2])
  redis.call("SADD",KEYS[#KEYS-1]..":refs",KEYS[3].."|"..message.id)
  redis.call("SET",KEYS[#KEYS-1],"attached")
end
redis.call("ZADD", KEYS[3], ARGV[1], ARGV[2])
if ARGV[3] ~= "" then redis.call("ZADD", KEYS[4], ARGV[4], ARGV[3]) end
redis.call("ZADD", KEYS[5], ARGV[1], ARGV[7])
if ARGV[8] ~= "" then redis.call("ZREM", KEYS[6], ARGV[8]) end
for index = 7,  #KEYS - 2 - extra - directExtra - groupExtra do redis.call("HINCRBY", KEYS[index], ARGV[5], 1) end
redis.call("SET", KEYS[1], ARGV[2], "EX", 86400)
redis.call("SET", KEYS[2], ARGV[6], "EX", 86400)
return { 1, ARGV[2] }
`

function decodeRedisJson<T>(value: unknown): T {
    // @upstash/redis automatically deserializes JSON responses by default.
    // Lua EVAL may therefore return the message as an object, not JSON text.
    return (typeof value === "string" ? JSON.parse(value) : value) as T
}

type ForwardSource={chatId:string;messageId:string}
type MediaAuthorization={mode:"off"|"reject"|"owner"|"forward";keys:string[];value:string;member:string;sourceId:string;sourceKind:""|"direct"|"group";sourceGeneration:string;sourceChatId:string}

async function authorizeLegacyMedia(senderId:string,chatId:string,message:Message,forwardedFrom?:ForwardSource):Promise<MediaAuthorization>{
    const base={keys:[],value:"",member:"",sourceId:"",sourceKind:"" as const,sourceGeneration:"",sourceChatId:""}
    if(process.env.LEGACY_MEDIA_OWNERSHIP_ENFORCED!=="true"||!message.mediaUrl)return {...base,mode:"off"}
    // Strict mode accepts only managed legacy Blob attachments. Arbitrary
    // external URLs and encrypted namespaces cannot bypass the ownership gate.
    if(!isLegacyBlobUrl(message.mediaUrl))return {...base,mode:"reject"}
    if(!forwardedFrom)return {...base,mode:"owner",value:legacyMediaOwnerBinding(senderId,conversationPolicyKey(chatId))}
    if(!legacyUploadScopeSchema.safeParse({version:1,chatId:forwardedFrom.chatId}).success)return {...base,mode:"reject"}
    const sourceChatId=forwardedFrom.chatId
    const policy=conversationPolicyKey(sourceChatId)
    if(await db.exists(policy))return {...base,mode:"reject"}
    const sourceKey="chat:"+sourceChatId+":messages"
    let keys:string[],member:string,sourceKind:"direct"|"group",sourceGeneration=""
    if(sourceChatId.startsWith("group--")){
        const groupKey="group:"+sourceChatId.slice(7)
        const membershipKey=groupKey+":members"
        const raw=await db.get(groupKey)
        const group=decodeRedisJson<Group|null>(raw)
        const generation=groupMembershipGeneration(group)
        if(group?.id!==sourceChatId.slice(7)||generation===null||Number(await db.sismember(membershipKey,senderId))!==1)return {...base,mode:"reject"}
        sourceGeneration=String(generation)
        keys=[sourceKey,policy,membershipKey,groupKey,"user:"+senderId]
        member=senderId
        sourceKind="group"
    }else{
        const direct=await getDirectChatAuthorization(db,sourceChatId,senderId)
        if(!direct)return {...base,mode:"reject"}
        keys=[sourceKey,policy,...direct.keys]
        member=direct.peer
        sourceKind="direct"
        sourceGeneration=direct.generation
    }
    // The exact row is checked again in the persistence script together with
    // current membership and source policy, before adding the new reference.
    const rows=await db.zrange(sourceKey,0,-1) as unknown[]
    for(const row of rows){
        try{
            const raw=typeof row==="string"?row:JSON.stringify(row)
            const source=JSON.parse(raw) as Message
            if(source.id===forwardedFrom.messageId&&!source.isDeleted&&source.senderId!=="system"&&source.mediaUrl===message.mediaUrl&&(!source.expiresAt||source.expiresAt>message.timestamp)){
                return {mode:"forward",keys,value:raw,member,sourceId:source.id,sourceKind,sourceGeneration,sourceChatId}
            }
        }catch{continue}
    }
    return {...base,mode:"reject"}
}

type GroupSendSnapshot={authorization:GroupMutationAuthorization;raw:string;roster:string[]}

async function groupSendSnapshotCurrent(chatId:string,snapshot:GroupSendSnapshot){
    const [allowed,raw,members]=await Promise.all([
        groupMutationAuthorizationCurrent(db,chatId,snapshot.authorization),
        db.get(snapshot.authorization.keys[0]),
        db.smembers(snapshot.authorization.keys[1])
    ])
    return allowed&&(typeof raw==="string"?raw:JSON.stringify(raw))===snapshot.raw&&groupRosterFingerprint(members as string[])===groupRosterFingerprint(snapshot.roster)
}

async function persistMessageOnce(options: { senderId: string; chatId: string; requestId: string; fingerprint: string; outboxRecord: string; message: Message; recipientIds: string[]; forwardedFrom?: ForwardSource; groupSnapshot?:GroupSendSnapshot; direct?:DirectChatAuthorization }) {
    const { senderId, chatId, requestId, fingerprint, outboxRecord, message, recipientIds } = options
    const messageKey = `chat:${chatId}:messages`
    const idempotencyKey = `message:idempotency:${senderId}:${chatId}:${requestId}`
    const fingerprintKey = `${idempotencyKey}:fingerprint`
    const serializedMessage = JSON.stringify(message)
    const expiryRaw = message.expiresAt ? JSON.stringify({ chatKey: messageKey, messageId: message.id, raw: serializedMessage }) : ""
    const deliveryKey = `chat:${chatId}:delivery:outbox`
    const trackedMedia = isLegacyBlobUrl(message.mediaUrl)
    const authorization=await authorizeLegacyMedia(senderId,chatId,message,options.forwardedFrom)
    const groupId=chatId.startsWith("group--")?chatId.slice(7):null
    const destinationKeys=options.groupSnapshot?.authorization.keys||options.direct?.keys||[]
    const keys = [idempotencyKey, fingerprintKey, messageKey, "chat:expiring", deliveryKey, "media:orphans", ...recipientIds.map(memberId => `user:${memberId}:unread`), ...destinationKeys, ...authorization.keys, legacyMediaStateKey(trackedMedia ? message.mediaUrl! : ""), conversationPolicyKey(chatId)]
    const result = await db.eval(atomicPersistMessage, keys, [String(message.timestamp), serializedMessage, expiryRaw, String(message.expiresAt || ""), chatId, fingerprint, outboxRecord, message.mediaUrl || "", trackedMedia ? "1" : "0",authorization.mode,authorization.value,authorization.member,authorization.sourceId,groupId?(options.groupSnapshot?.authorization.mode==="moderator"?"admin":"member"):options.direct?"direct":"",senderId,options.direct?.peer||"",options.direct?.generation||"","commit",authorization.sourceKind,authorization.sourceGeneration,authorization.sourceChatId,options.groupSnapshot?.raw||"",JSON.stringify(options.groupSnapshot?.roster||[]),options.groupSnapshot?.authorization.moderatorEmail||""]) as [number | string, string]
    return { created: Number(result[0]) === 1, conflict: Number(result[0]) === -1, blocked: Number(result[0]) === -2, mediaUnavailable: Number(result[0]) === -3, mediaForbidden: Number(result[0]) === -4, mediaPending: Number(result[0]) === -5, groupUnavailable: Number(result[0]) === -6, directUnavailable: Number(result[0]) === -7, message: Number(result[0]) < -1 ? null : decodeRedisJson<Message>(result[1]) }
}

async function isValidReplyTarget(chatId: string, replyTo?: { id: string }) {
    if (!replyTo) return true

    const rawMessages = (await db.zrange(`chat:${chatId}:messages`, 0, -1)) as unknown[]
    for (const raw of rawMessages) {
        try {
            const message = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Message
            if (message.id === replyTo.id) {
                return message.senderId !== 'system' && !message.isDeleted
            }
        } catch {
            continue
        }
    }
    return false
}

export async function POST(req: Request) {
    let operation = 'parse request'
    try {
        let body: unknown
        try {
            body = await req.json()
        } catch {
            return new Response('Request body must be valid JSON', { status: 400 })
        }
        const payload = sendMessagePayloadValidator.parse(body)
        const { text, chatId } = payload

        operation = 'authenticate sender'
        const session = await getServerSession(authOptions)
        if (!session?.user?.id || session.user.mfaPending) {
            return new Response('Unauthorized', { status: 401 })
        }

        // A tab can outlive a cookie change. Never send a queued draft under a different login.
        if (payload.expectedSenderId && payload.expectedSenderId !== session.user.id) {
            return new Response('Account changed. Reload the conversation.', { status: 412 })
        }
        const requestId = payload.requestId || nanoid()
        let fingerprint = createHash("sha256").update(JSON.stringify({ text, mediaUrl: payload.mediaUrl, mediaType: payload.mediaType, fileName: payload.fileName, fileSize: payload.fileSize, duration: payload.duration, replyTo: payload.replyTo, forwardedFrom: payload.forwardedFrom })).digest("hex")
        operation = 'load sender profile'
        const senderRaw = await fetchRedis('get', `user:${session.user.id}`) as string | User | null
        const parsedSender = (typeof senderRaw === 'string' ? JSON.parse(senderRaw) : senderRaw) as User
        const timeStamp = Date.now()

        // GROUP CHAT FLOW
        if (chatId.startsWith('group--')) {
            const groupId = chatId.replace('group--', '')
            const isMember = (await db.sismember(`group:${groupId}:members`, session.user.id)) as 0 | 1
            if (!isMember && !session.user.isSuperAdmin) {
                return new Response('Unauthorized: You are not a member of this group', { status: 403 })
            }

            const groupRaw = await db.get(`group:${groupId}`)
            if (!groupRaw) return new Response('Group not found', { status: 404 })
            const group = (typeof groupRaw === 'string' ? JSON.parse(groupRaw) : groupRaw) as Group
            const groupAccess=await getGroupMutationAuthorization(db,chatId,session.user.id,Boolean(session.user.isSuperAdmin))
            if(!groupAccess)return new Response("Forbidden",{status:403})
            if(groupMembershipGeneration(group)!==groupAccess.generation)return new Response("Group changed. Refresh and retry.",{status:409})
            const allMembers=(await db.smembers(groupAccess.keys[1])) as string[]
            if(!Array.isArray(allMembers)||allMembers.some(id=>typeof id!=="string"||!/^[A-Za-z0-9_-]{1,128}$/.test(id)))return new Response("Group membership unavailable",{status:409})
            const groupSnapshot:GroupSendSnapshot={authorization:groupAccess,raw:typeof groupRaw==="string"?groupRaw:JSON.stringify(groupRaw),roster:[...allMembers].sort()}
            const isAdmin = resolveAdminIds(group).includes(session.user.id) || groupAccess.mode==="moderator"
            if ((group.settings?.onlyAdminsCanSendMessages || group.settings?.announcementsOnly) && !isAdmin) {
                return new Response('Only group admins can send messages', { status: 403 })
            }
            const rawSenderPreferences = await db.get(groupPreferencesKey(session.user.id, groupId))
            const senderPreferences = groupPreferencesOrDefault(rawSenderPreferences)
            if (await db.exists(conversationPolicyKey(chatId))) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
            const groupIdempotencyKey = `message:idempotency:${session.user.id}:${chatId}:${requestId}`
            const existingGroupSend = await db.get(groupIdempotencyKey)
            if (existingGroupSend) {
                const probeKeys=[groupIdempotencyKey,`${groupIdempotencyKey}:fingerprint`,`chat:${chatId}:messages`,"chat:expiring",`chat:${chatId}:delivery:outbox`,"media:orphans",...groupAccess.keys,legacyMediaStateKey(""),conversationPolicyKey(chatId)]
                const replay=await db.eval(atomicPersistMessage,probeKeys,["","","","",chatId,fingerprint,"","","0","off","","","",groupAccess.mode==="moderator"?"admin":"member",session.user.id,"","","probe","","","",groupSnapshot.raw,JSON.stringify(groupSnapshot.roster),groupAccess.moderatorEmail]) as [number|string,unknown]
                const code=Number(replay[0])
                if(code===-2)return new Response(PLAINTEXT_POLICY_ERROR,{status:409})
                if(code===-6)return new Response("Group changed. Refresh and retry.",{status:409})
                if(code===-1)return new Response("Idempotency key was already used with a different message payload",{status:409})
                if(code===0){
                    if(!(await groupSendSnapshotCurrent(chatId,groupSnapshot)))return new Response("Group changed. Refresh and retry.",{status:409})
                    if(await db.exists(conversationPolicyKey(chatId)))return new Response(PLAINTEXT_POLICY_ERROR,{status:409})
                    return Response.json(decodeRedisJson<Message>(replay[1]))
                }
                if(code!==-8)return new Response("Unable to verify message retry",{status:503})
            }
            if (!(await isValidReplyTarget(chatId, payload.replyTo))) {
                return new Response('Cannot reply to a deleted or system-generated message', { status: 400 })
            }
            const { success: isAllowed } = await rateLimit(session.user.id, 'send_message', { limit: 15, windowSeconds: 10 })
            if (!isAllowed) return new Response('Too many messages sent. Please slow down.', { status: 429, headers: { 'Retry-After': '5' } })

            const messageData = {
                id: nanoid(),
                clientRequestId: requestId,
                receiverId: `group--${groupId}`,
                senderId: session.user.id,
                text,
                timestamp: timeStamp,
                expiresAt: group.settings?.disappearingMessagesSeconds ? timeStamp + group.settings.disappearingMessagesSeconds * 1000 : undefined,
                mediaUrl: payload.mediaUrl,
                mediaType: payload.mediaType,
                fileName: payload.fileName,
                fileSize: payload.fileSize,
                duration: payload.duration,
                senderName: parsedSender?.name || 'Group Member',
                senderImg: senderPreferences.hideProfilePhoto ? undefined : parsedSender?.image,
                replyTo: payload.replyTo
            }

            const message = messageValidator.parse(messageData)

            const recipientMembers = groupSnapshot.roster.filter((memberId) => memberId !== session.user.id)
            const pusherMessage = { ...message, senderImg: senderPreferences.hideProfilePhoto || message.senderImg?.startsWith('data:') || (message.senderImg?.length || 0) > 2048 ? undefined : message.senderImg }
            const deliveryKey = `chat:${chatId}:delivery:outbox`
            const deliveryRecord = JSON.stringify({ event: 'incoming-message', payload: pusherMessage, groupRoster:groupRosterFingerprint(groupSnapshot.roster),groupGeneration:groupAccess.generation })
            operation = 'persist group message atomically'
            const persisted = await persistMessageOnce({ senderId: session.user.id, chatId, requestId, fingerprint, outboxRecord: deliveryRecord, message, recipientIds: recipientMembers, forwardedFrom:payload.forwardedFrom, groupSnapshot })
            if (persisted.groupUnavailable) return new Response("Group is no longer available.", {status:409})
            if (persisted.blocked) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
            if (persisted.mediaUnavailable) return new Response("Attachment is no longer available. Upload it again.", { status: 409 })
            if (persisted.mediaForbidden) return new Response("Attachment is not authorized for this conversation.", { status: 403 })
            if (persisted.mediaPending) return new Response("Attachment verification pending. Retry sending without uploading again.", { status: 409, headers: { "Retry-After": "3" } })
            if (persisted.conflict) return new Response("Idempotency key was already used with a different message payload", { status: 409 })
            if (!persisted.created) {
                if(!(await groupSendSnapshotCurrent(chatId,groupSnapshot)))return new Response("Group changed. Refresh and retry.",{status:409})
                if(await db.exists(conversationPolicyKey(chatId)))return new Response(PLAINTEXT_POLICY_ERROR,{status:409})
                return Response.json(persisted.message)
            }

            // The outbox record was committed with the message. Remove it only
            // after Pusher confirms acceptance; reconnect history retries failures.
            operation = 'broadcast group message'
            if(!(await groupSendSnapshotCurrent(chatId,groupSnapshot))||await db.exists(conversationPolicyKey(chatId)))return new Response("Group changed. Refresh and retry.",{status:409})
            const broadcastResult = await Promise.allSettled([
                pusherServer.trigger(toPusherKey(`private-chat:${chatId}`), 'incoming-message', pusherMessage)
            ])
            if (broadcastResult[0].status === 'fulfilled') {
                await db.zrem(deliveryKey, deliveryRecord)
            } else {
                console.error('Pusher group message broadcast deferred to outbox retry:', broadcastResult[0].reason)
            }

            // Notify members; unread counters were committed atomically above.
            operation = 'notify group members'
            await Promise.all(recipientMembers.map(async (memberId) => {
                const rawPreferences = await db.get(groupPreferencesKey(memberId, groupId))
                const preferences = groupPreferencesOrDefault(rawPreferences)
                if (preferences.notifications === 'muted') return
                if(!(await db.sismember(groupAccess.keys[1],memberId))||await db.exists(conversationPolicyKey(chatId)))return
                if(!(await groupMutationAuthorizationCurrent(db,chatId,groupAccess)))return
                try {
                    await pusherServer.trigger(toPusherKey(`private-user:${memberId}:chats`), 'new_message', {
                        ...pusherMessage,
                        senderName: `${parsedSender?.name || 'User'} (${group?.name || 'Group'})`
                    })
                } catch (error) {
                    console.error('Pusher group notification failed:', error)
                }
            }))

            if(!(await groupSendSnapshotCurrent(chatId,groupSnapshot))||await db.exists(conversationPolicyKey(chatId)))return new Response("Group changed. Refresh and retry.",{status:409})
            return Response.json(message)
        }

        // 1-ON-1 DIRECT CHAT FLOW
        const ids = chatId.split('--')
        if (ids.length !== 2) {
            return new Response('Invalid chat ID', { status: 400 })
        }

        const [userId1, userId2] = ids
        if (session.user.id !== userId1 && session.user.id !== userId2) {
            return new Response('Unauthorized', { status: 401 })
        }

        const friendId = session.user.id === userId1 ? userId2 : userId1

        const direct=await getDirectChatAuthorization(db,chatId,session.user.id)
        if(!direct)return new Response("Unauthorized",{status:401})
        // Generation-bound retries cannot return a prior friendship's message.
        if(direct.generation)fingerprint=createHash("sha256").update(JSON.stringify([fingerprint,direct.generation])).digest("hex")
        if (await db.exists(conversationPolicyKey(chatId))) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
        const directIdempotencyKey = `message:idempotency:${session.user.id}:${chatId}:${requestId}`
        const existingDirectSend = await db.get(directIdempotencyKey)
        if (existingDirectSend) {
            // Read-only probe uses the same atomic access and fingerprint checks
            // as persistence. It does not consume the new-message rate limit.
            const probeKeys=[directIdempotencyKey,`${directIdempotencyKey}:fingerprint`,`chat:${chatId}:messages`,"chat:expiring",`chat:${chatId}:delivery:outbox`,"media:orphans",...direct.keys,legacyMediaStateKey(""),conversationPolicyKey(chatId)]
            const replay=await db.eval(atomicPersistMessage,probeKeys,["","","","",chatId,fingerprint,"","","0","off","","","","direct",direct.actor,direct.peer,direct.generation,"probe"]) as [number|string,unknown]
            const code=Number(replay[0])
            if(code===-2)return new Response(PLAINTEXT_POLICY_ERROR,{status:409})
            if(code===-7)return new Response("Unauthorized",{status:401})
            if(code===-1)return new Response("Idempotency key was already used with a different message payload",{status:409})
            if(code===0){
                if(!(await directChatAuthorizationCurrent(db,chatId,direct)))return new Response("Unauthorized",{status:401})
                if(await db.exists(conversationPolicyKey(chatId)))return new Response(PLAINTEXT_POLICY_ERROR,{status:409})
                return Response.json(decodeRedisJson<Message>(replay[1]))
            }
            if(code!==-8)return new Response("Unable to verify message retry",{status:503})
        }
        if (!(await isValidReplyTarget(chatId, payload.replyTo))) {
            return new Response('Cannot reply to a deleted or system-generated message', { status: 400 })
        }
        const { success: isAllowed } = await rateLimit(session.user.id, 'send_message', { limit: 15, windowSeconds: 10 })
        if (!isAllowed) return new Response('Too many messages sent. Please slow down.', { status: 429, headers: { 'Retry-After': '5' } })

        const messageData = {
            id: nanoid(),
                clientRequestId: requestId,
            receiverId: friendId,
            senderId: session.user.id,
            text,
            timestamp: timeStamp,
            mediaUrl: payload.mediaUrl,
            mediaType: payload.mediaType,
            fileName: payload.fileName,
            fileSize: payload.fileSize,
            duration: payload.duration,
            senderName: parsedSender?.name || 'User',
            senderImg: parsedSender?.image,
            replyTo: payload.replyTo
        }

        const message = messageValidator.parse(messageData)
        const pusherMessage = {
            ...message,
            senderImg: parsedSender?.image?.startsWith('data:') || (parsedSender?.image?.length || 0) > 2048 ? undefined : parsedSender?.image
        }
        const deliveryKey = `chat:${chatId}:delivery:outbox`
        const deliveryRecord = JSON.stringify({ event: 'incoming-message', payload: pusherMessage, friendshipGeneration:direct.generation })

        operation = 'persist direct message atomically'
        const persisted = await persistMessageOnce({ senderId: session.user.id, chatId, requestId, fingerprint, outboxRecord: deliveryRecord, message, recipientIds: [friendId], forwardedFrom:payload.forwardedFrom,direct })
        if(persisted.directUnavailable)return new Response("Unauthorized",{status:401})
        if (persisted.blocked) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
            if (persisted.mediaUnavailable) return new Response("Attachment is no longer available. Upload it again.", { status: 409 })
            if (persisted.mediaForbidden) return new Response("Attachment is not authorized for this conversation.", { status: 403 })
            if (persisted.mediaPending) return new Response("Attachment verification pending. Retry sending without uploading again.", { status: 409, headers: { "Retry-After": "3" } })
        if (persisted.conflict) return new Response("Idempotency key was already used with a different message payload", { status: 409 })
        if (!persisted.created) {
            if(!(await directChatAuthorizationCurrent(db,chatId,direct)))return new Response("Unauthorized",{status:401})
            if (await db.exists(conversationPolicyKey(chatId))) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
            return Response.json(persisted.message)
        }

        // Realtime delivery is durable: the chat event is removed from the
        // outbox only after Pusher accepts it. History reconnect retries it.
        // Recheck before publishing plaintext on chat and private notification channels.
        // A future activation transaction must additionally drain in-flight sends;
        // a Redis check cannot be atomic with an external provider request.
        operation = 'broadcast direct message'
        if (await db.exists(conversationPolicyKey(chatId))) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
        if(!(await directChatAuthorizationCurrent(db,chatId,direct)))return new Response("Unauthorized",{status:401})
        const broadcastResults = await Promise.allSettled([
            pusherServer.trigger(toPusherKey(`private-chat:${chatId}`), 'incoming-message', pusherMessage),
            pusherServer.trigger(toPusherKey(`private-user:${friendId}:chats`), 'new_message', {
                // Personal notifications carry routing metadata only. Never
                // duplicate text, reply excerpts, media URLs or filenames.
                id: message.id,
                senderId: message.senderId,
                receiverId: message.receiverId,
                timestamp: message.timestamp,
                senderName: parsedSender?.name || 'User'
            })
        ])
        if (broadcastResults[0].status === 'fulfilled') await db.zrem(deliveryKey, deliveryRecord)
        else console.error('Pusher direct chat delivery deferred to outbox retry:', broadcastResults[0].reason)
        if (broadcastResults[1].status === 'rejected') console.error('Pusher direct chat-list notification failed:', broadcastResults[1].reason)

        if(!(await directChatAuthorizationCurrent(db,chatId,direct)))return new Response("Unauthorized",{status:401})
        if (await db.exists(conversationPolicyKey(chatId))) return new Response(PLAINTEXT_POLICY_ERROR, { status: 409 })
        return Response.json(message)
    } catch (error) {
        console.error(`[message/send] Failed during ${operation}:`, error)
        if (error instanceof z.ZodError) {
            return new Response('Invalid request payload', { status: 422 })
        }
        if (error instanceof Error) {
            return new Response(error.message, { status: 500 })
        }
        return new Response('Internal server error', { status: 500 })
    }
}
