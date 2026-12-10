import {z} from "zod"

export const chatEncryptionStatusSchema=z.object({
  chatId:z.string().min(1).max(256),
  mode:z.enum(["legacy","reserved"]),
  encryptionActive:z.literal(false),
  experimentAvailable:z.boolean(),
}).strict()
export type ChatEncryptionStatus=z.infer<typeof chatEncryptionStatusSchema>

export async function fetchChatEncryptionStatus(chatId:string,signal?:AbortSignal):Promise<ChatEncryptionStatus>{
  const response=await fetch("/api/e2ee/conversation-status?chatId="+encodeURIComponent(chatId),{credentials:"same-origin",cache:"no-store",signal})
  if(!response.ok)throw new Error("Conversation security status unavailable.")
  const status=chatEncryptionStatusSchema.parse(await response.json())
  if(status.chatId!==chatId)throw new Error("Conversation security identity mismatch.")
  return status
}
export function requireLegacyMode(status:ChatEncryptionStatus){
  if(status.mode!=="legacy")throw new Error("Plaintext messaging is disabled for this conversation.")
}
