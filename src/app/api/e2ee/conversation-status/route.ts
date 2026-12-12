import {getServerSession} from "next-auth"
import {authOptions} from "@/lib/auth"
import {db} from "@/lib/db"
import {hasCurrentChatAccess} from "@/lib/chat-access"
import {conversationPolicyKey} from "@/lib/e2ee/conversation-policy"
import {deviceRegistryOrigin} from "@/lib/e2ee/device-policy"
import {rateLimit} from "@/lib/ratelimit"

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
    const experimentAvailable=!reserved&&process.env.E2EE_KEY_DISTRIBUTION_ENABLED==="true"&&
      process.env.E2EE_DEVICE_EVENTS_ENABLED==="true"&&process.env.E2EE_EXPERIMENTAL_MESSAGES_ENABLED==="true"&&Boolean(deviceRegistryOrigin())
    return json({chatId,mode:reserved?"reserved":"legacy",encryptionActive:false,experimentAvailable})
  }catch{return json({message:"Conversation security status unavailable."},503)}
}
