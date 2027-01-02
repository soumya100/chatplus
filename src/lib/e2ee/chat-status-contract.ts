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
  await rememberDirectPolicy(chatId,status.mode,status.directPilot?.activationId)
  signal?.throwIfAborted()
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

// A server restore must not quietly reopen an encrypted conversation as a
// plaintext one on a browser that has already observed a reservation. Store
// the canonical pair digest and activation only. Never reconstruct server state.
export async function rememberDirectPolicy(chatId:string,mode:"reserved"|"legacy",activationId?:string){
  const ids=chatId.split("--")
  if(ids.length!==2||!ids.every(Boolean)||ids[0]===ids[1]||chatId.startsWith("group--"))throw Error("Invalid direct chat.")
  if(activationId!==undefined&&(mode!=="reserved"||!/^[a-f0-9]{32}$/.test(activationId)))throw Error("Invalid direct activation.")
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(["direct",...ids.sort()])))
  const key=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("")
  await new Promise<void>((resolve,reject)=>{
    const open=indexedDB.open("chatplus-direct-policy",1)
    const failure=()=>reject(Error("Unable to verify this browser’s encryption record."))
    let blocked=false
    open.onblocked=()=>{blocked=true;failure()}
    open.onerror=failure
    open.onupgradeneeded=()=>open.result.createObjectStore("reservations")
    open.onsuccess=()=>{
      const db=open.result
      if(blocked){db.close();return}
      try{
        // One transaction per check serializes observations across tabs.
        const tx=db.transaction("reservations",mode==="reserved"?"readwrite":"readonly")
        tx.oncomplete=()=>resolve()
        tx.onabort=failure
        const store=tx.objectStore("reservations")
        const read=store.get(key)
        read.onsuccess=()=>{
          const prior:unknown=read.result
          if(prior!==undefined){
            if(mode==="legacy" || (prior!=="reserved" && (typeof prior!=="string" || !/^[a-f0-9]{32}$/.test(prior) || (activationId!==undefined&&prior!==activationId)))){
              tx.abort()
              return
            }
          }
          if(mode==="reserved"&&(prior===undefined||(prior==="reserved"&&activationId)))store.put(activationId??"reserved",key)
        }
      }catch{failure()}finally{db.close()}
    }
  })
}
