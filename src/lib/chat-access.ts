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
