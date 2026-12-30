import {getServerSession} from "next-auth"
import {authOptions} from "@/lib/auth"
import {db} from "@/lib/db"
import {hasCurrentChatAccess} from "@/lib/chat-access"
import {conversationPolicyKey} from "@/lib/e2ee/conversation-policy"
import {deviceRegistryOrigin} from "@/lib/e2ee/device-policy"
import {productionCutoverAllowed,productionScope} from "@/lib/e2ee/staging-cutover-policy"
import {rateLimit} from "@/lib/ratelimit"
import {getDirectEncryptedRoomContext} from "@/lib/e2ee/message-store"

export const runtime="nodejs"
export const dynamic="force-dynamic"
const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"private, no-store"}})
export async function GET(req:Request){
  try{
    const session=await getServerSession(authOptions)
    const actor=session?.user?.id
    if(!actor||session?.user?.mfaPending)return json({message:"Unauthorized"},401)
    const chatId=new URL(req.url).searchParams.get("chatId")||""
    const ids=chatId.split("--")
    if(chatId.length>256||chatId.startsWith("group--")||ids.length!==2||!ids.every(Boolean)||ids[0]===ids[1])return json({message:"Invalid direct conversation."},400)
    if(!(await hasCurrentChatAccess(db,chatId,actor)))return json({message:"Forbidden"},403)
    if(!(await rateLimit(actor,"e2ee-conversation-status",{limit:180,windowSeconds:60})).success)return json({message:"Too many requests."},429)
    // This check must never depend on feature flags or the consent record.
    const reserved=Boolean(await db.exists(conversationPolicyKey(chatId)))
    const origin=deviceRegistryOrigin()
    const peer=ids.find(id=>id!==actor)
    const experimentAvailable=!reserved&&!productionScope(origin)&&process.env.E2EE_KEY_DISTRIBUTION_ENABLED==="true"&&
      process.env.E2EE_DEVICE_EVENTS_ENABLED==="true"&&process.env.E2EE_EXPERIMENTAL_MESSAGES_ENABLED==="true"&&Boolean(origin)
    const setup=!reserved&&origin&&peer&&productionCutoverAllowed(origin,actor,peer)
    // A pilot is still reserved, never a legacy fallback. The direct POST
    // transaction independently rechecks the exact persistent policy.
    const direct=reserved&&origin&&peer&&process.env.E2EE_DIRECT_CIPHERTEXT_PILOT_ENABLED==="true"&&
      process.env.E2EE_KEY_DISTRIBUTION_ENABLED==="true"&&process.env.E2EE_DEVICE_EVENTS_ENABLED==="true"&&
      Number.isSafeInteger(session.user.authVersion)&&Number(session.user.authVersion)>=0
      ?await getDirectEncryptedRoomContext(origin,actor,peer):null
    return json({chatId,mode:reserved?"reserved":"legacy",encryptionActive:Boolean(direct&&origin==="https://chatplus-delta.vercel.app"&&process.env.VERCEL_ENV==="production"),experimentAvailable,
      ...(setup?{directSetupAvailable:true}:{}),...(direct?{directPilot:{activationId:direct.activationId}}:{})})
  }catch{return json({message:"Conversation security status unavailable."},503)}
}
