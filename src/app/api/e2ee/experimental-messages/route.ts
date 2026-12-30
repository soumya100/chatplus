import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { rateLimit } from "@/lib/ratelimit"
import { deviceRegistryOrigin } from "@/lib/e2ee/device-policy"
import { productionScope } from "@/lib/e2ee/staging-cutover-policy"
import { experimentalMessageRequestSchema } from "@/lib/e2ee/message-contract"
import { getExperimentalRoomContext, processExperimentalMessage } from "@/lib/e2ee/message-store"
import { pusherServer } from "@/lib/pusher"
import { e2eeWakeupChannel, E2EE_WAKEUP_EVENT, experimentalSendReceiptSchema } from "@/lib/e2ee/wakeup-contract"

export const runtime="nodejs"
export const dynamic="force-dynamic"
const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"private, no-store"}})

async function readRequest(req:Request){
  if(!req.body||req.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="application/json") throw new Error("Invalid request")
  const reader=req.body.getReader()
  const chunks:Uint8Array[]=[]
  let size=0
  try{
    for(;;){
      const {done,value}=await reader.read()
      if(done) break
      size+=value.byteLength
      if(size>24576){await reader.cancel();throw new Error("Request too large")}
      chunks.push(value)
    }
    return experimentalMessageRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")))
  }finally{reader.releaseLock()}
}

// Read-only routing metadata. POST independently checks the signed room and generation.
export async function GET(req:Request){
  try{
    const session=await getServerSession(authOptions)
    if(!session?.user?.id||session.user.mfaPending)return json({message:"Unauthorized"},401)
    const origin=deviceRegistryOrigin()
    if(!origin||new URL(req.url).origin!==origin||process.env.E2EE_KEY_DISTRIBUTION_ENABLED!=="true"||
       !Number.isSafeInteger(session.user.authVersion)||Number(session.user.authVersion)<0)return json({message:"Experimental messaging unavailable."},403)
    const peer=new URL(req.url).searchParams.get("peerAccountId")||""
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(peer)||peer===session.user.id)return json({message:"Invalid peer."},400)
    if(!(await rateLimit(session.user.id,"e2ee-experimental-room",{limit:120,windowSeconds:60})).success)return json({message:"Too many requests."},429)
    const context=await getExperimentalRoomContext(origin,session.user.id,peer)
    return context?json(context):json({message:"Encrypted message request denied."},403)
  }catch{return json({message:"Experimental room unavailable."},503)}
}

export async function POST(req:Request){
  try{
    const session=await getServerSession(authOptions)
    if(!session?.user?.id||session.user.mfaPending) return json({message:"Unauthorized"},401)
    const origin=deviceRegistryOrigin()
    // GET supplies the friendship context needed for direct keys. The test
    // room POST is separate from delivery into an activated direct room.
    if(!origin||productionScope(origin)||process.env.E2EE_KEY_DISTRIBUTION_ENABLED!=="true"||process.env.E2EE_DEVICE_EVENTS_ENABLED!=="true"||
       process.env.E2EE_EXPERIMENTAL_MESSAGES_ENABLED!=="true"||req.headers.get("origin")!==origin||
       !Number.isSafeInteger(session.user.authVersion)||Number(session.user.authVersion)<0) return json({message:"Experimental messaging unavailable."},403)
    if(!(await rateLimit(session.user.id,"e2ee-experimental-messages",{limit:60,windowSeconds:60})).success) return json({message:"Too many requests."},429)
    const body=await readRequest(req).catch(()=>null)
    if(!body) return json({message:"Invalid signed ciphertext request."},400)
    const result=await processExperimentalMessage(session.user.id,session.user.authVersion!,origin,body)
    if(result.status===-1) return json({message:"Signed request already used."},409)
    if(result.status===-2) return json({message:"Message identity conflict."},409)
    if(result.status===-3) return json({message:"Recipient device set changed. Prepare and rotate the session."},409)
    if(result.status===-4) return json({message:"Experimental history limit reached."},429)
    if(result.status!==1) return json({message:"Encrypted message request denied."},403)
    if(body.action==="send"){
      const receipt=experimentalSendReceiptSchema.parse(result.body)
      if(receipt.eventId!==body.eventId)throw Error("Unexpected encrypted send receipt.")
      if(!receipt.duplicate){
        // Only a wakeup, after durable ciphertext commit. No sender, room,
        // event ID, sequence, ciphertext, keys or message text leaves here.
        try{
          const channels=[e2eeWakeupChannel(body.peerAccountId),...(body.ownRecipients?.length?[e2eeWakeupChannel(session.user.id)]:[])]
          await Promise.allSettled(channels.map(channel=>pusherServer.trigger(channel,E2EE_WAKEUP_EVENT,{version:1})))
        }catch{
          // Polling recovers missed hints; never turn a committed send into a
          // failure or log provider errors that could contain routing data.
        }
      }
      return json(receipt,202)
    }
    return json(result.body,200)
  }catch{return json({message:"Experimental encrypted messaging unavailable."},503)}
}
