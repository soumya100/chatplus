import {getServerSession} from "next-auth"
import {authOptions} from "@/lib/auth"
import {rateLimit} from "@/lib/ratelimit"
import {deviceRegistryOrigin,recentDeviceSession} from "@/lib/e2ee/device-policy"
import {consentRequestSchema} from "@/lib/e2ee/consent-contract"
import {processConsent} from "@/lib/e2ee/consent-store"
import {stagingCutoverAllowed,productionCutoverAllowed,productionScope} from "@/lib/e2ee/staging-cutover-policy"

export const runtime="nodejs"
export const dynamic="force-dynamic"
const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"private, no-store"}})
async function readRequest(req:Request){
  if(!req.body||req.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="application/json")throw new Error("Invalid request")
  const reader=req.body.getReader()
  const chunks:Uint8Array[]=[]
  let size=0
  try{
    for(;;){
      const {done,value}=await reader.read()
      if(done)break
      size+=value.byteLength
      if(size>32768){await reader.cancel();throw new Error("Request too large")}
      chunks.push(value)
    }
    return consentRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")))
  }finally{reader.releaseLock()}
}
export async function POST(req:Request){
  try{
    const session=await getServerSession(authOptions)
    if(!session?.user?.id||session.user.mfaPending)return json({message:"Unauthorized"},401)
    const origin=deviceRegistryOrigin()
    if(!origin||req.headers.get("origin")!==origin||process.env.E2EE_KEY_DISTRIBUTION_ENABLED!=="true"||
      process.env.E2EE_DEVICE_EVENTS_ENABLED!=="true"||!Number.isSafeInteger(session.user.authVersion)||Number(session.user.authVersion)<0)return json({message:"Experimental consent unavailable."},403)
    const body=await readRequest(req).catch(()=>null)
    if(!body)return json({message:"Invalid signed consent request."},400)
    if(body.action==="commit-staging-pilot"&&!stagingCutoverAllowed(origin,session.user.id,body.peerAccountId))return json({message:"Staging cutover unavailable."},403)
    if(body.action==="commit-production-direct"&&!productionCutoverAllowed(origin,session.user.id,body.peerAccountId))return json({message:"Direct activation unavailable."},403)
    const maintenance=body.action==="readiness-context"||body.action==="invalidate"
    // Closing enrollment still permits withdrawal and existing-room maintenance.
    if(productionScope(origin)&&!maintenance&&body.action!=="cancel"&&body.action!=="status"&&
      !productionCutoverAllowed(origin,session.user.id,body.peerAccountId))return json({message:"Direct setup unavailable."},403)
    if(!maintenance&&(process.env.E2EE_EXPERIMENTAL_MESSAGES_ENABLED!=="true"||process.env.E2EE_CONSENT_ENABLED!=="true"))return json({message:"Experimental consent unavailable."},403)
    if(!(await rateLimit(session.user.id,maintenance?"e2ee-readiness-maintenance":"e2ee-consent",{limit:maintenance?60:20,windowSeconds:60})).success)return json({message:"Too many requests."},429)
    if(!maintenance&&body.action!=="status"&&!recentDeviceSession(session.user))return json({message:"Sign in again before changing experimental consent."},403)
    const result=await processConsent(origin,session.user.id,session.user.authVersion!,body)
    if(result.status===-1)return json({message:"Signed consent request already used."},409)
    if(result.status===-2)return json({message:"Consent proposal changed. Refresh consent status."},409)
    if(result.status===-3)return json({message:"Device roster changed. Compare current devices again."},409)
    if(result.status===-4)return json({message:"Conversation is reserved; activation changes are unavailable."},409)
    if(result.status===-6)return json({message:"An existing proposal or test room still has data. Wait for it to expire before starting direct setup."},409)
    if(result.status===-5)return json({message:"Activation preparation checks no longer pass. Refresh and resolve the blockers."},409)
    if(result.status!==1)return json({message:"Consent request denied."},403)
    return json(result.body)
  }catch{return json({message:"Experimental consent unavailable."},503)}
}
