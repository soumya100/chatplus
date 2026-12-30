import {z} from "zod"

export const chatEncryptionStatusSchema=z.object({
  chatId:z.string().min(1).max(256),
  mode:z.enum(["legacy","reserved"]),
  encryptionActive:z.boolean(),
  experimentAvailable:z.boolean(),
  directSetupAvailable:z.literal(true).optional(),
  directPilot:z.object({activationId:z.string().regex(/^[a-f0-9]{32}$/)}).strict().optional(),
}).strict().refine(s=>(!s.encryptionActive||Boolean(s.directPilot))&&(!s.directPilot||(s.mode==="reserved"&&!s.experimentAvailable))&&
  (!s.directSetupAvailable||(s.mode==="legacy"&&!s.experimentAvailable&&!s.encryptionActive)),"Invalid direct pilot mode")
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

// No forwarding path may use the legacy transport or a cached activation.
export function requireDirectForwardDestination(status:ChatEncryptionStatus,accountId:string,peerId:string){
  const valid=(id:string)=>/^[A-Za-z0-9_-]{1,128}$/.test(id)&&!id.includes("--")
  if(!valid(accountId)||!valid(peerId)||accountId===peerId||status.chatId!==[accountId,peerId].sort().join("--")||status.mode!=="reserved"||!status.directPilot)throw Error("Destination is not an available direct encrypted pilot.")
  return status.directPilot.activationId
}
