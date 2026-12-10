import {createHash} from "node:crypto"

export function isLegacyBlobUrl(value:unknown):value is string{
  if(typeof value!=="string"||value.length>4096)return false
  try{
    const url=new URL(value)
    return url.protocol==="https:"&&!url.username&&!url.password&&!url.port&&!url.search&&!url.hash&&url.pathname.length>1&&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.public\.blob\.vercel-storage\.com$/i.test(url.hostname)
      &&!url.pathname.startsWith("/community-encrypted/")&&!url.pathname.startsWith("/e2ee/")
  }catch{return false}
}
export function legacyMediaStateKey(url:string){
  return "media:legacy-state:"+createHash("sha256").update(url).digest("hex")
}
