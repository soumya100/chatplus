import {groupMembershipGeneration} from "@/lib/group"
import {createHash} from "node:crypto"
import { friendshipGenerationKey } from "@/lib/e2ee/friendship-generation"
import { isSuperAdminEmail } from "@/lib/superadmin"

/** Enforce current chat access before any message read or mutation. */
type ChatAccessRedis = {
    sismember(key: string, member: string): Promise<number | boolean>
    get?(key: string): Promise<unknown>
}


export type DirectChatAuthorization={actor:string;peer:string;generation:string;keys:string[]}

function accountAvailable(raw:unknown,id:string){
    try{
        const account=typeof raw==="string"?JSON.parse(raw):raw as {id?:string;suspendedAt?:unknown}|null
        return account?.id===id&&account.suspendedAt==null
    }catch{return false}
}

export async function getDirectChatAuthorization(db:ChatAccessRedis,chatId:string,actor:string):Promise<DirectChatAuthorization|null>{
    if(!db.get||chatId.startsWith("group--")||chatId.length>256)return null
    const ids=chatId.split("--")
    if(ids.length!==2||ids[0]===ids[1]||!ids.includes(actor)||!ids.every(id=>/^[A-Za-z0-9_-]{1,128}$/.test(id)))return null
    const peer=ids.find(id=>id!==actor)!
    const keys=[`user:${actor}:friends`,`user:${peer}:friends`,friendshipGenerationKey(actor,peer),`user:${actor}`,`user:${peer}`]
    const [a,b,generation,actorRaw,peerRaw]=await Promise.all([db.sismember(keys[0],peer),db.sismember(keys[1],actor),db.get(keys[2]),db.get(keys[3]),db.get(keys[4])])
    if(Number(a)!==1||Number(b)!==1||!accountAvailable(actorRaw,actor)||!accountAvailable(peerRaw,peer))return null
    if(generation!=null&&(typeof generation!=="string"||!/^[a-f0-9]{64}$/.test(generation)))return null
    return {actor,peer,generation:typeof generation==="string"?generation:"",keys}
}

export async function directChatAuthorizationCurrent(db:ChatAccessRedis,chatId:string,snapshot:DirectChatAuthorization){
    const current=await getDirectChatAuthorization(db,chatId,snapshot.actor)
    return current!==null&&current.peer===snapshot.peer&&current.generation===snapshot.generation
}

export async function hasCurrentChatAccess(db: ChatAccessRedis, chatId: string, userId: string): Promise<boolean> {
    if (!userId || !chatId || chatId.length > 256) return false
    if (chatId.startsWith("group--")) {
        const groupId = chatId.slice("group--".length)
        if (!groupId) return false
        // System administrators can inspect group conversations for platform moderation.
        // Direct conversations remain private and are never covered by this exception.
        if (db.get) {
            const rawUser = await db.get(`user:${userId}`)
            try {
                const user = typeof rawUser === "string" ? JSON.parse(rawUser) : rawUser as any
                if (isSuperAdminEmail(user?.email)) return true
            } catch {}
        }
        return Number(await db.sismember(`group:${groupId}:members`, userId)) === 1
    }
    return (await getDirectChatAuthorization(db,chatId,userId))!==null
}

export type GroupMutationAuthorization={
    actor:string
    groupId:string
    keys:string[]
    mode:"member"|"moderator"
    moderatorEmail:string
    generation:number
}

// The authenticated server determines moderation eligibility. Never accept a
// caller-provided role. A moderator must still have a live account and group.
export async function getGroupMutationAuthorization(db:ChatAccessRedis,chatId:string,actor:string,allowModerator:boolean):Promise<GroupMutationAuthorization|null>{
    if(!db.get||!chatId.startsWith("group--")||chatId.length>256||!/^[A-Za-z0-9_-]{1,128}$/.test(actor))return null
    const groupId=chatId.slice(7)
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(groupId))return null
    const keys=[`group:${groupId}`,`group:${groupId}:members`,`user:${actor}`]
    const [groupRaw,member,accountRaw]=await Promise.all([db.get(keys[0]),db.sismember(keys[1],actor),db.get(keys[2])])
    try{
        const group=typeof groupRaw==="string"?JSON.parse(groupRaw):groupRaw as {id?:string}|null
        const account=typeof accountRaw==="string"?JSON.parse(accountRaw):accountRaw as {id?:string;email?:unknown;suspendedAt?:unknown}|null
        const generation=groupMembershipGeneration(group)
        if(group?.id!==groupId||generation===null||!accountAvailable(account,actor))return null
        if(allowModerator&&typeof account?.email==="string"&&isSuperAdminEmail(account.email)){
            return {actor,groupId,keys,mode:"moderator",moderatorEmail:account.email,generation}
        }
        if(Number(member)!==1)return null
        return {actor,groupId,keys,mode:"member",moderatorEmail:"",generation}
    }catch{return null}
}

export async function groupMutationAuthorizationCurrent(db:ChatAccessRedis,chatId:string,snapshot:GroupMutationAuthorization){
    const current=await getGroupMutationAuthorization(db,chatId,snapshot.actor,snapshot.mode==="moderator")
    return current!==null&&current.groupId===snapshot.groupId&&current.mode===snapshot.mode&&current.moderatorEmail===snapshot.moderatorEmail&&current.generation===snapshot.generation
}

/** Delivery-only roster binding, not an encrypted membership generation. */
export function groupRosterFingerprint(members:string[]){
    return createHash("sha256").update(JSON.stringify([...members].sort())).digest("hex")
}
