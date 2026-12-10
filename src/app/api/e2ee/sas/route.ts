import {getServerSession} from "next-auth"
import {authOptions} from "@/lib/auth"
import {rateLimit} from "@/lib/ratelimit"
import {deviceRegistryOrigin} from "@/lib/e2ee/device-policy"
import {sasRequestSchema} from "@/lib/e2ee/sas-contract"
import {processSasRequest} from "@/lib/e2ee/sas-store"

export const runtime="nodejs"
export const dynamic="force-dynamic"
const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"private, no-store"}})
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
      if(size>8192){await reader.cancel();throw Error("Request too large")}
      chunks.push(value)
    }
    return sasRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")))
  }finally{reader.releaseLock()}
}
export async function POST(req:Request){
  try{
    const session=await getServerSession(authOptions)
    if(!session?.user?.id||session.user.mfaPending)return json({message:"Unauthorized"},401)
    const origin=deviceRegistryOrigin()
    if(!origin||req.headers.get("origin")!==origin||process.env.E2EE_DEVICE_REGISTRY_ENABLED!=="true"||
      process.env.E2EE_KEY_DISTRIBUTION_ENABLED!=="true"||process.env.E2EE_SAS_ENABLED!=="true"||
      !Number.isSafeInteger(session.user.authVersion)||Number(session.user.authVersion)<0)return json({message:"SAS transport unavailable."},403)
    if(!(await rateLimit(session.user.id,"e2ee-sas",{limit:60,windowSeconds:60})).success)return json({message:"Too many requests."},429)
    const body=await readRequest(req).catch(()=>null)
    if(!body)return json({message:"Invalid signed SAS request."},400)
    const result=await processSasRequest(origin,session.user.id,session.user.authVersion!,body)
    if(result.status===-1||result.status===-2)return json({message:"SAS request replay or transaction conflict."},409)
    if(result.status===-3)return json({message:"SAS flow unavailable or expired."},404)
    if(result.status===-4)return json({message:"SAS flow event limit reached."},429)
    if(result.status!==1)return json({message:"SAS request denied."},403)
    return json(result.body,body.action==="send"?202:200)
  }catch{return json({message:"SAS transport unavailable."},503)}
}
