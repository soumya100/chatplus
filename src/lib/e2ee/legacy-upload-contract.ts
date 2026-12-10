import {z} from "zod"

const identifier=/^[A-Za-z0-9_-]{1,128}$/
export const legacyUploadScopeSchema=z.object({
  version:z.literal(1),
  chatId:z.string().min(1).max(256).refine(value=>{
    if(value.startsWith("group--"))return identifier.test(value.slice(7))
    const ids=value.split("--")
    return ids.length===2&&ids[0]!==ids[1]&&ids.every(id=>identifier.test(id))
  }),
}).strict()
export function parseLegacyUploadScope(payload:string|null|undefined){
  if(typeof payload!=="string"||payload.length>512)throw Error("UPLOAD_SCOPE_REQUIRED")
  try{return legacyUploadScopeSchema.parse(JSON.parse(payload))}
  catch{throw Error("UPLOAD_SCOPE_REQUIRED")}
}
