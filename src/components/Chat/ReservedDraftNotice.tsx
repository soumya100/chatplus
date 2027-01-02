"use client"

import {useEffect, useState} from "react"
import {directDraftKeys} from "@/lib/offline-message-queue"

// Mount only in an already reserved chat. The sender can remove an obsolete
// local queue, never erase server history or silently force eligibility.
export default function ReservedDraftNotice({accountId,peerId}:{accountId:string;peerId:string}) {
  const [keys,setKeys]=useState<string[]>([])
  const [failed,setFailed]=useState(false)
  const [confirming,setConfirming]=useState(false)
  const [busy,setBusy]=useState(false)
  const [version,setVersion]=useState(0)
  useEffect(()=>{
    let current=true
    const check=()=>{
      void directDraftKeys(accountId,peerId).then(ids=>{
        if(current){setKeys(ids);setFailed(false);setConfirming(false)}
      },()=>{if(current){setFailed(true);setConfirming(false)}})
    }
    check()
    window.addEventListener("focus",check)
    return ()=>{current=false;window.removeEventListener("focus",check)}
  },[accountId,peerId,version])
  async function discard(){
    if(!confirming||busy||!keys.length)return
    setBusy(true)
    try{
      await directDraftKeys(accountId,peerId,keys)
      setKeys([])
    }catch{setFailed(true)}
    finally{setConfirming(false);setBusy(false)}
  }
  if(failed)return <p role="alert" className="p-2 text-xs">Could not verify the ordinary message queue. <button type="button" className="underline" onClick={()=>setVersion(v=>v+1)}>Check again</button></p>
  if(!keys.length)return null
  return <aside className="border-b bg-amber-50 p-3 text-sm text-amber-950" aria-label="Unsent ordinary messages">
    <p>This browser has {keys.length} queued ordinary message(s) for this chat. They are stored without end-to-end encryption and will not be sent here.</p>
    {confirming?<div className="flex flex-wrap gap-4">
      <p>Deleting these local copies cannot be undone.</p>
      <button type="button" disabled={busy} className="font-semibold underline" onClick={()=>void discard()}>Delete these local copies</button>
      <button type="button" disabled={busy} className="underline" onClick={()=>setConfirming(false)}>Cancel</button>
    </div>:<button type="button" className="underline" onClick={()=>setConfirming(true)}>Review deletion</button>}
  </aside>
}
