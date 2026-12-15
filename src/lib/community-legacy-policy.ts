import {db} from "@/lib/db"
import {conversationPolicyKey} from "@/lib/e2ee/conversation-policy"

// Every linked group is part of the legacy community plaintext boundary.
export function communityLegacyPolicyKeys(groupIds:unknown):string[]|null{
  if(groupIds===undefined)return []
  if(!Array.isArray(groupIds)||groupIds.length>20||groupIds.some(id=>typeof id!=="string"||!/^[A-Za-z0-9_-]{1,128}$/.test(id)))return null
  return Array.from(new Set<string>(groupIds)).map(id=>conversationPolicyKey("group--"+id))
}
export async function communityLegacyBlocked(groupIds:unknown){
  const keys=communityLegacyPolicyKeys(groupIds)
  return keys===null||((await Promise.all(keys.map(key=>db.exists(key)))).some(Boolean))
}
