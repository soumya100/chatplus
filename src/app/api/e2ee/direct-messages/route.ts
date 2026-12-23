import {getServerSession} from "next-auth"
import {authOptions} from "@/lib/auth"
import {rateLimit} from "@/lib/ratelimit"
import {deviceRegistryOrigin} from "@/lib/e2ee/device-policy"
import {directMessageRequestSchema,directReceiptSchema} from "@/lib/e2ee/direct-message-contract"
import {getDirectEncryptedRoomContext,processDirectEncryptedMessage} from "@/lib/e2ee/message-store"
import {experimentalSendReceiptSchema} from "@/lib/e2ee/wakeup-contract"

export const runtime="nodejs"
export const dynamic="force-dynamic"
const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"private, no-store"}})
const enabled=()=>process.env.E2EE_DIRECT_CIPHERTEXT_PILOT_ENABLED==="true"&&process.env.E2EE_KEY_DISTRIBUTION_ENABLED==="true"&&process.env.E2EE_DEVICE_EVENTS_ENABLED==="true"
async function readRequest(req:Request){
  if(!req.body||req.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="application/json")throw Error("Invalid request")
  const reader=req.body.getReader()
  const chunks:Uint8Array[]=[]
  let size=0
  try{
    for(;;){
      const {done,value}=await reader.read()
      if(done)break
      size+=value.byteLength
      if(size>24576){await reader.cancel();throw Error("Request too large")}
      chunks.push(value)
    }
    return directMessageRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")))
  }finally{reader.releaseLock()}
}
// Default-off reserved pilot. Indexed history is still a bounded storage
// policy, not a production SLA or an experimental-room conversion.
export async function GET(req:Request){
  try{
    const session=await getServerSession(authOptions)
    if(!session?.user?.id||session.user.mfaPending)return json({message:"Unauthorized"},401)
    const origin=deviceRegistryOrigin()
    if(!enabled()||!origin||new URL(req.url).origin!==origin||!Number.isSafeInteger(session.user.authVersion)||Number(session.user.authVersion)<0)return json({message:"Direct encrypted transport unavailable."},403)
    if(!(await rateLimit(session.user.id,"e2ee-direct-room",{limit:60,windowSeconds:60})).success)return json({message:"Too many requests."},429)
    const peer=new URL(req.url).searchParams.get("peerAccountId")||""
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(peer)||peer.includes("--")||peer===session.user.id)return json({message:"Invalid peer."},400)
    const context=await getDirectEncryptedRoomContext(origin,session.user.id,peer)
    return context?json(context):json({message:"Direct encrypted transport unavailable."},403)
  }catch{return json({message:"Direct encrypted transport unavailable."},503)}
}
export async function POST(req:Request){
  try{
    const session=await getServerSession(authOptions)
    if(!session?.user?.id||session.user.mfaPending)return json({message:"Unauthorized"},401)
    const origin=deviceRegistryOrigin()
    if(!enabled()||!origin||req.headers.get("origin")!==origin||!Number.isSafeInteger(session.user.authVersion)||Number(session.user.authVersion)<0)return json({message:"Direct encrypted transport unavailable."},403)
    if(!(await rateLimit(session.user.id,"e2ee-direct-messages",{limit:60,windowSeconds:60})).success)return json({message:"Too many requests."},429)
    const body=await readRequest(req).catch(()=>null)
    if(!body)return json({message:"Invalid signed ciphertext request."},400)
    const result=await processDirectEncryptedMessage(session.user.id,session.user.authVersion!,origin,body)
    if(result.status===-1||result.status===-2||result.status===-3)return json({message:"Encrypted request conflict. Refresh the current device and conversation state."},409)
    if(result.status===-4)return json({message:"Pilot ciphertext storage quota reached. Existing unexpired messages were preserved."},429)
    if(result.status===-6)return json({message:"Encrypted history index unavailable. Contact support; no plaintext fallback."},503)
    if(result.status!==1)return json({message:"Direct encrypted transport unavailable."},403)
    if(body.action==="send"){
      const receipt=experimentalSendReceiptSchema.parse(result.body)
      if(receipt.eventId!==body.eventId)throw Error("Unexpected send receipt")
      return json(receipt,202)
    }
    if(body.action==="receipt"){
      const receipt=directReceiptSchema.parse(result.body)
      if(receipt.eventId!==body.eventId||(receipt.state==="accepted"&&receipt.fingerprint!==body.fingerprint))throw Error("Unexpected reconciliation receipt")
      return json(receipt)
    }
    return json(result.body)
  }catch{return json({message:"Direct encrypted transport unavailable."},503)}
}
