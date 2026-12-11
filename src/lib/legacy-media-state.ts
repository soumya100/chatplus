import {createHash} from "node:crypto"
import {legacyUploadScopeSchema} from "./e2ee/legacy-upload-contract"

export function isLegacyBlobUrl(value:unknown):value is string{
  if(typeof value!=="string"||value.length>4096)return false
  try{
    const url=new URL(value)
    const decoded=decodeURIComponent(url.pathname)
    const segments=decoded.split("/")
    if(decoded.includes("\\")||segments.some(segment=>segment==="."||segment===".."||/%[a-f0-9]{2}/i.test(segment)))return false
    if(["community-encrypted","e2ee"].includes(segments[1]?.toLowerCase()||""))return false
    return url.protocol==="https:"&&!url.username&&!url.password&&!url.port&&!url.search&&!url.hash&&url.pathname.length>1&&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.public\.blob\.vercel-storage\.com$/i.test(url.hostname)
      &&!url.pathname.startsWith("/community-encrypted/")&&!url.pathname.startsWith("/e2ee/")
  }catch{return false}
}
export function legacyMediaStateKey(url:string){
  return "media:legacy-state:"+createHash("sha256").update(url).digest("hex")
}


export function legacyChatIdFromMessageKey(value:unknown):string|null{
  if(typeof value!=="string"||!value.startsWith("chat:")||!value.endsWith(":messages"))return null
  const chatId=value.slice(5,-9)
  return legacyUploadScopeSchema.safeParse({version:1,chatId}).success?chatId:null
}

// Set only after an audited reference migration; no application writer.
export const LEGACY_MEDIA_INDEX_MARKER="media:legacy-reference-index:v1"

// Bind verified provider provenance to the uploader and canonical conversation.
export function legacyMediaOwnerBinding(userId:string,policyKey:string){
  return createHash("sha256").update(JSON.stringify(["legacy-media-owner-v1",userId,policyKey])).digest("hex")
}
