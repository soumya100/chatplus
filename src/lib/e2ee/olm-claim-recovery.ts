// App journal and native SDK storage cannot commit atomically. A recorded
// applying intent is never replayed; recovery obtains a fresh native request
// and fresh one-time keys, or observes that the native state already advanced.
export type OlmClaimIntent={version:1;stage:"claiming"|"applying";requestId:string;generation:string}
export type NativeClaim={id?:string;body:string}
type Options<T extends NativeClaim>={
  generation:string;recover:boolean;
  read:()=>Promise<OlmClaimIntent|undefined>;
  write:(intent:OlmClaimIntent|undefined)=>Promise<void>;
  missing:()=>Promise<T|null>;
  claim:(request:T)=>Promise<string>;
  beforeApply:()=>Promise<void>;
  apply:(request:T,response:string)=>Promise<unknown>;
}
export async function prepareNativeOlmClaim<T extends NativeClaim>(o:Options<T>){
  const previous=await o.read()
  if(previous&&!o.recover)throw new Error("Interrupted Olm session preparation. Use explicit recovery.")
  if(previous&&(previous.version!==1||!["claiming","applying"].includes(previous.stage)||typeof previous.requestId!=="string"))throw new Error("Invalid native recovery journal. Do not reuse this browser identity.")
  const pending=await o.missing()
  if(!pending){
    if(previous)await o.write(undefined)
    return "already-prepared" as const
  }
  if(!pending.id)throw new Error("Missing native claim request identity.")
  if(previous?.stage==="applying"&&previous.requestId===pending.id)throw new Error("Native claim outcome is ambiguous. Reopen the browser; do not replay this request.")
  const intent:OlmClaimIntent={version:1,stage:"claiming",requestId:pending.id,generation:o.generation}
  await o.write(intent)
  // Never persist a claim response. A lost response consumes the server
  // prekey; explicit recovery always obtains new single-use keys.
  const response=await o.claim(pending)
  await o.beforeApply()
  await o.write({...intent,stage:"applying"})
  await o.apply(pending,response)
  if(await o.missing())throw new Error("Native SDK still requires sessions. Recover before using this device.")
  await o.write(undefined)
  return "prepared" as const
}
