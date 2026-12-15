import {getServerSession} from "next-auth"
import {z} from "zod"
import {authOptions} from "@/lib/auth"
import {rateLimit} from "@/lib/ratelimit"
import {deviceRegistryOrigin,recentDeviceSession} from "@/lib/e2ee/device-policy"
import {stagingCutoverAllowed} from "@/lib/e2ee/staging-cutover-policy"
import {legacyMigrationApprovalSchema} from "@/lib/e2ee/legacy-migration-approval"
import {consumedHistoryMetadata,reviewLegacyMigrationChallenge} from "@/lib/e2ee/legacy-migration-challenge-store"

export const runtime="nodejs"
export const dynamic="force-dynamic"
const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"private, no-store"}})
const peer=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).refine(v=>!v.includes("--"))
const requestSchema=z.discriminatedUnion("action",[
  z.object({action:z.literal("metadata"),peerAccountId:peer}).strict(),
  z.object({action:z.literal("review"),peerAccountId:peer}).strict(),
  z.object({action:z.literal("approve"),peerAccountId:peer,challenge:z.string().regex(/^[a-f0-9]{32}$/),approval:legacyMigrationApprovalSchema}).strict(),
])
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
      if(size>4096){await reader.cancel();throw Error("Request too large")}
      chunks.push(value)
    }
    return requestSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")))
  }finally{reader.releaseLock()}
}
// Deliberately no issuance, consumption, import, or cutover operation.
// This is only a staging approval review and collection rehearsal.
export async function POST(req:Request){
  try{
    const session=await getServerSession(authOptions)
    if(!session?.user?.id||session.user.mfaPending)return json({message:"Unauthorized"},401)
    const origin=deviceRegistryOrigin()
    if(process.env.E2EE_LEGACY_MIGRATION_APPROVAL_ENABLED!=="true"||!origin||
      new URL(req.url).origin!==origin||req.headers.get("origin")!==origin||!recentDeviceSession(session.user))
      return json({message:"Migration approval unavailable."},403)
    if(!(await rateLimit(session.user.id,"e2ee-legacy-migration-approval",{limit:20,windowSeconds:60})).success)
      return json({message:"Too many requests."},429)
    const body=await readRequest(req).catch(()=>null)
    if(!body)return json({message:"Invalid migration approval request."},400)
    if(!stagingCutoverAllowed(origin,session.user.id,body.peerAccountId))return json({message:"Migration approval unavailable."},403)
    if(body.action==="approve"&&body.approval.accountId!==session.user.id)return json({message:"Migration approval unavailable."},403)
    const result=body.action==="metadata"
      ?await consumedHistoryMetadata(origin,session.user.id,body.peerAccountId,session.user.authVersion!)
      :await reviewLegacyMigrationChallenge(origin,session.user.id,body.peerAccountId,session.user.authVersion!,
      body.action==="approve"?{challenge:body.challenge,approval:body.approval}:undefined)
    return result?json(result):json({message:"Migration challenge unavailable or changed."},409)
  }catch{return json({message:"Migration approval unavailable."},503)}
}
