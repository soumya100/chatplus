"use client"

import {useCallback,useEffect,useRef,useState} from "react"
import {useSession} from "next-auth/react"
import {pusherClient} from "@/lib/pusher"
import {e2eeWakeupChannel,e2eeWakeupSchema,E2EE_WAKEUP_EVENT} from "@/lib/e2ee/wakeup-contract"
import {sasSessionIdentity} from "@/lib/e2ee/sas-contract"
import Link from "next/link"
import ReservedDraftNotice from "./ReservedDraftNotice"
import {confirmEarlierMessage,recoverPilotReceipts,deliverPilotHistory,reconcilePilotHistory,reviewPilotHistory,type LegacyReview,inspectExperimentalComposer,readExperimentalMessages,readDirectMessagePage,readDirectMessageWindow,sendExperimentalMessage,maintainDirectSession,queueOfflineDirectMessage,reconcileDirectPending,setAsideBlockedDirectMessage,checkSetAsideReceipt,clearOfflineDirectGrant,type TestMessageView} from "@/lib/e2ee/browser-enrollment"
import {fetchChatEncryptionStatus,requireDirectForwardDestination} from "@/lib/e2ee/chat-status-contract"
import {advanceDirectSync,projectDirectSyncedPage,type DirectSyncState,type DirectAction} from "@/lib/e2ee/direct-message-actions"
import {DIRECT_OUTBOX_LIMIT} from "@/lib/e2ee/direct-outbox"
import {matchesPendingDraft,type BlockedDirectHead,type ExperimentalComposerState} from "@/lib/e2ee/experimental-composer-state"

type Props={accountId:string;peerId:string;peerName:string;productionDirect?:boolean;directActivationId?:string}
export default function ExperimentalConversation(props:Props){
  const {data:session,status}=useSession()
  const user=session?.user
  const identity=status==="authenticated"&&user?.id===props.accountId?sasSessionIdentity(user.id,user.authVersion,user.authenticatedAt,user.mfaPending??false):null
  if(!identity)return <p role="status" className="p-4 text-sm">Encrypted session unavailable.</p>
  return <ActiveExperimentalConversation key={JSON.stringify([identity,props.peerId,props.directActivationId||"test"])} {...props} sessionIdentity={identity}/>
}
function ActiveExperimentalConversation({accountId,peerId,peerName,productionDirect,directActivationId,sessionIdentity}:Props&{sessionIdentity:string}){
  const [messages,setMessages]=useState<TestMessageView[]>([])
  const syncRef=useRef<DirectSyncState<TestMessageView>|undefined>(undefined)
  const [sync,setSync]=useState<DirectSyncState<TestMessageView>|undefined>()
  const [syncNotice,setSyncNotice]=useState("")
  const lastSync=useRef(0)
  const [projectionTime,setProjectionTime]=useState(0)
  const [draft,setDraft]=useState("")
  const [messageAction,setMessageAction]=useState<DirectAction|undefined>()
  const [forwardTarget,setForwardTarget]=useState(peerId)
  const [forwardFriends,setForwardFriends]=useState<{id:string;name:string}[]>([])
  const [forwardListNotice,setForwardListNotice]=useState("")
  const [forwardResult,setForwardResult]=useState<{peerId:string;uncertain:boolean}|null>(null)
  useEffect(()=>{
    if(messageAction?.kind!=="forward")return
    const controller=new AbortController()
    setForwardFriends([]);setForwardListNotice("Loading destinations…")
    void (async()=>{
      try{
        const response=await fetch("/api/friends/list",{cache:"no-store",credentials:"same-origin",signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10000)])})
        if(!response.ok)throw Error("Destination list unavailable.")
        const raw:unknown=await response.json()
        if(!Array.isArray(raw))throw Error("Invalid destination list.")
        const seen=new Set<string>()
        const entries:{id:string;name:string}[]=[]
        for(const row of raw){
          if(!row||typeof row.id!=="string"||!/^[A-Za-z0-9_-]{1,128}$/.test(row.id)||row.id.includes("--")||row.id===accountId||row.id===peerId||seen.has(row.id))continue
          seen.add(row.id)
          entries.push({id:row.id,name:typeof row.name==="string"&&row.name.trim()?row.name.slice(0,100):row.id})
          if(entries.length>=200)break
        }
        if(!controller.signal.aborted){setForwardFriends(entries);setForwardListNotice("Only destinations with an available encrypted chat can receive a copy.")}
      }catch{if(!controller.signal.aborted)setForwardListNotice("Other destinations unavailable.")}
    })()
    return ()=>controller.abort()
  },[accountId,peerId,messageAction?.kind])
  const [offline,setOffline]=useState(false)
  // Only a successful local enqueue grants the UI permission to offer
  // another offline compose. The native grant is authoritative.
  const [offlineQueueCount,setOfflineQueueCount]=useState(0)
  const lastDeliveryCheck=useRef(0)
  const cursor=useRef(0)
  const previousCursors=useRef<number[]>([])
  const [page,setPage]=useState({number:1,nextAfter:0,hasMore:false})
  const [composer,setComposer]=useState<ExperimentalComposerState>({kind:"blocked",reason:"Checking encrypted composer readiness…"})
  const [uncertain,setUncertain]=useState(false)
  const attempt=useRef<string|null>(null)
  const [busy,setBusy]=useState(false)
  const [notice,setNotice]=useState("")
  const [error,setError]=useState("")
  const lifecycle=useRef<AbortController|null>(null)
  const inFlight=useRef(false)
  const lastRead=useRef(0)
  const lastMaintenance=useRef(0)
  const maintenanceRound=useRef(0)
  const [maintenanceNotice,setMaintenanceNotice]=useState("")
  const refresh=useCallback(async(manual=false,requestedCursor?:number,requestedStack?:number[],restartSync=false)=>{
    const owner=lifecycle.current
    if(!owner||owner.signal.aborted||inFlight.current||(!manual&&document.visibilityState!=="visible"))return
    if(directActivationId&&!navigator.onLine){setOffline(true);setProjectionTime(Date.now());return}
    setOffline(false)
    if(!manual&&Date.now()-lastRead.current<5000)return
    lastRead.current=Date.now()
    inFlight.current=true
    setBusy(true)
    try{
      if(directActivationId&&navigator.onLine&&Date.now()-lastDeliveryCheck.current>=15000){
        lastDeliveryCheck.current=Date.now()
        try{
          const signal=AbortSignal.any([owner.signal,AbortSignal.timeout(15000)])
          const state=await reconcileDirectPending(accountId,peerId,directActivationId,signal)
          // A missing receipt cannot distinguish a lost reply from an unsent
          // message. Only the retry button may transmit a queued event.
          if(state.state==="unknown"&&lifecycle.current===owner&&!owner.signal.aborted){
            setNotice("Delivery is unconfirmed. The encrypted message stays on this browser until you retry it or the server confirms acceptance.")
          }
          if(state.state==="accepted"&&lifecycle.current===owner&&!owner.signal.aborted){
            setNotice("The server accepted the oldest queued message. Recipient decryption is still unconfirmed.")
            if(attempt.current===state.eventId){setDraft("");setMessageAction(undefined);attempt.current=null;setUncertain(false)}
          }
        }catch{
          if(lifecycle.current===owner&&!owner.signal.aborted)setNotice("Queued ciphertext remains local or unconfirmed. Retry after reconnect or review Security settings.")
        }
      }
      if(directActivationId&&document.visibilityState==="visible"&&navigator.onLine&&Date.now()-lastMaintenance.current>=60000){
        lastMaintenance.current=Date.now()
        try{
          const outcome=await maintainDirectSession(accountId,peerId,directActivationId,maintenanceRound.current++,AbortSignal.any([owner.signal,AbortSignal.timeout(30000)]))
          if(lifecycle.current===owner&&!owner.signal.aborted)setMaintenanceNotice(outcome==="manual"?"Automatic key maintenance requires compared devices or explicit recovery in Security settings.":outcome==="rotated"?"Direct key maintenance checked the current session.":"")
        }catch{
          if(lifecycle.current===owner&&!owner.signal.aborted)setMaintenanceNotice("Automatic key maintenance paused. Check Security settings if it persists.")
        }
      }
      owner.signal.throwIfAborted()
      const signal=AbortSignal.any([owner.signal,AbortSignal.timeout(15000)])
      if(directActivationId){
        const requested=requestedCursor??cursor.current
        const next=await readDirectMessagePage(accountId,peerId,directActivationId,requested,signal)
        if(!next.trustStamp)throw Error("Missing direct history trust scope.")
        if(lifecycle.current===owner&&!owner.signal.aborted){
          // Drop the entire cache when trust changes. Only the fresh page
          // may render until the new trust snapshot is scanned.
          if(restartSync||syncRef.current?.trustStamp!==next.trustStamp){
            syncRef.current=undefined;setSync(undefined);lastSync.current=0
          }
          setProjectionTime(Date.now())
          cursor.current=requested
          if(requestedStack)previousCursors.current=requestedStack
          setMessages(next.messages)
          setPage({number:previousCursors.current.length+1,nextAfter:next.nextAfter,hasMore:next.hasMore})
        }
        // Scan forward from a contiguous cursor independently of the visible
        // page. At most one four-page window per 30 seconds unless requested.
        if(manual||Date.now()-lastSync.current>=30000){
          lastSync.current=Date.now()
          const previous=syncRef.current
          const start=previous?.cursor??0
          try{
            const window=await readDirectMessageWindow(accountId,peerId,directActivationId,start,AbortSignal.any([owner.signal,AbortSignal.timeout(20000)]))
            if(window.trustStamp!==next.trustStamp)throw Error("Device trust changed while synchronizing.")
            const updated=advanceDirectSync(previous,start,window,Date.now())
            if(lifecycle.current===owner&&!owner.signal.aborted){
              syncRef.current=updated;setSync(updated);setSyncNotice("");setProjectionTime(Date.now())
            }
          }catch{
            // No stale plaintext cache after an uncertain authorization or
            // conflicting scan. Keep only the fresh visible-page result.
            if(lifecycle.current===owner&&!owner.signal.aborted){
              syncRef.current=undefined;setSync(undefined)
              setSyncNotice("History synchronization paused. Refresh to scan again.")
              setMessages([])
              throw Error("Encrypted history synchronization failed.")
            }
          }
        }
      }else{
        const next=await readExperimentalMessages(accountId,peerId,signal)
        if(lifecycle.current===owner&&!owner.signal.aborted)setMessages(next)
      }
      const readiness=await inspectExperimentalComposer(accountId,peerId,AbortSignal.any([owner.signal,AbortSignal.timeout(15000)]),directActivationId)
      if(lifecycle.current===owner&&!owner.signal.aborted){
        setComposer(readiness)
        setOfflineQueueCount(0)
        if(matchesPendingDraft(readiness,attempt.current)){
          setDraft("")
          setMessageAction(undefined)
          attempt.current=null
          setUncertain(false)
          setNotice("Your encrypted message is saved on this browser. Use Retry encrypted message to send it again.")
        }
      }
    }catch{
      if(lifecycle.current===owner&&!owner.signal.aborted){
        setMessages([])
        syncRef.current=undefined;setSync(undefined);lastSync.current=0
        setPage(p=>({...p,hasMore:false}))
        setComposer({kind:"blocked",reason:"Unable to verify encrypted composer readiness. Refresh or check Security settings."})
        setError("Encrypted history or readiness unavailable. Retry after checking your device and session.")
      }
    }finally{inFlight.current=false;if(lifecycle.current===owner&&!owner.signal.aborted)setBusy(false)}
  },[accountId,peerId,directActivationId])
  useEffect(()=>{
    const owner=new AbortController()
    lifecycle.current=owner
    let channel:ReturnType<typeof pusherClient.subscribe>|undefined
    let name:string|undefined
    let pending:number|undefined
    const schedule=()=>{
      if(owner.signal.aborted||pending!==undefined)return
      pending=window.setTimeout(()=>{pending=undefined;void refresh()},Math.max(0,5000-(Date.now()-lastRead.current)))
    }
    const wake=(raw:unknown)=>{if(e2eeWakeupSchema.safeParse(raw).success)schedule()}
    try{
      name=e2eeWakeupChannel(accountId)
      channel=pusherClient.subscribe(name)
      channel.bind(E2EE_WAKEUP_EVENT,wake)
      channel.bind("pusher:subscription_succeeded",schedule)
    }catch{ /* Foreground polling remains available. */ }
    const poll=window.setInterval(schedule,30000)
    const connection=()=>{setOffline(!navigator.onLine);if(navigator.onLine){lastDeliveryCheck.current=0;schedule()}}
    connection()
    window.addEventListener("online",connection)
    window.addEventListener("offline",connection)
    window.addEventListener("focus",schedule)
    document.addEventListener("visibilitychange",schedule)
    schedule()
    return ()=>{
      owner.abort()
      if(lifecycle.current===owner)lifecycle.current=null
      window.clearInterval(poll)
      if(pending!==undefined)window.clearTimeout(pending)
      window.removeEventListener("online",connection)
      window.removeEventListener("offline",connection)
      if(directActivationId)clearOfflineDirectGrant(accountId,peerId,directActivationId)
      syncRef.current=undefined
      window.removeEventListener("focus",schedule)
      document.removeEventListener("visibilitychange",schedule)
      try{channel?.unbind(E2EE_WAKEUP_EVENT,wake);channel?.unbind("pusher:subscription_succeeded",schedule);if(channel&&name)pusherClient.unsubscribe(name)}catch{}
    }
  },[accountId,peerId,directActivationId,refresh])
  async function forwardToOther(destination:string){
    const owner=lifecycle.current
    if(!owner||owner.signal.aborted||inFlight.current||!navigator.onLine||!directActivationId||messageAction?.kind!=="forward"||!draft.trim()||uncertain||composer.kind!=="ready"||destination===peerId||forwardResult?.uncertain||!forwardFriends.some(friend=>friend.id===destination))return
    inFlight.current=true;setBusy(true);setError("");setNotice("");setForwardResult(null)
    let attempted=false
    try{
      const signal=AbortSignal.any([owner.signal,AbortSignal.timeout(20000)])
      const targetChat=[accountId,destination].sort().join("--")
      const targetStatus=await fetchChatEncryptionStatus(targetChat,signal)
      const activationId=requireDirectForwardDestination(targetStatus,accountId,destination)
      signal.throwIfAborted()
      // Re-encrypt as a new destination-scoped event; no source reference
      // or original sender metadata is included. Never retry from here.
      const eventId=Array.from(crypto.getRandomValues(new Uint8Array(16)),byte=>byte.toString(16).padStart(2,"0")).join("")
      attempted=true
      const result=await sendExperimentalMessage(accountId,destination,draft,{directActivationId:activationId,eventId,signal,directAction:{kind:"forward"}})
      if(lifecycle.current===owner&&!owner.signal.aborted){
        setNotice(result);setForwardResult({peerId:destination,uncertain:false});setMessageAction(undefined);setDraft("")
      }
    }catch{
      if(lifecycle.current===owner&&!owner.signal.aborted){
        if(attempted){
          // The destination may already own a durable pending ciphertext.
          // Do not offer a second compose or retry of that copy here.
          setForwardResult({peerId:destination,uncertain:true});setMessageAction(undefined);setDraft("")
          setError("Forwarding outcome uncertain. Open the destination to reconcile its pending ciphertext or verify history before composing another copy.")
        }else setError("Destination encrypted chat unavailable. Nothing was submitted. Choose a different destination.")
      }
    }finally{inFlight.current=false;if(lifecycle.current===owner&&!owner.signal.aborted)setBusy(false)}
  }
  async function resolveDelivery(head:BlockedDirectHead,mode:"hold"|"check"){
    const owner=lifecycle.current
    if(!owner||owner.signal.aborted||inFlight.current||!navigator.onLine||!directActivationId)return
    if(mode==="hold"&&(composer.kind!=="blocked"||composer.blockedHead?.fingerprint!==head.fingerprint))return
    inFlight.current=true
    setBusy(true)
    setError("")
    setNotice("")
    try{
      const signal=AbortSignal.any([owner.signal,AbortSignal.timeout(20000)])
      const resolve=mode==="hold"?setAsideBlockedDirectMessage:checkSetAsideReceipt
      const state=await resolve(accountId,peerId,directActivationId,sessionIdentity,head,signal)
      if(lifecycle.current!==owner||owner.signal.aborted)return
      if(mode==="hold"){
        lastMaintenance.current=0
        if(attempt.current===head.eventId){
          setDraft("");setMessageAction(undefined);attempt.current=null;setUncertain(false)
        }
      }
      setNotice(state==="accepted"?"Server acceptance confirmed. The recipient may still need to decrypt the message.":
        state==="held"?"Message set aside on this browser. Delivery remains unknown.":
        "No receipt yet. The message remains set aside.")
    }catch{
      if(lifecycle.current===owner&&!owner.signal.aborted)setError("Could not confirm the outbox change. Check the current status before trying again.")
    }finally{
      inFlight.current=false
      if(lifecycle.current===owner&&!owner.signal.aborted){
        setBusy(false)
        // Refresh the visible state without triggering delivery of the next entry.
        lastDeliveryCheck.current=Date.now()
        await refresh(true)
      }
    }
  }
  async function act(action:"send"|"retry"|"history"){
    if(action==="history"){await refresh(true);return}
    if(directActivationId&&!navigator.onLine&&action==="retry")return
    const owner=lifecycle.current
    const mayQueueOffline=Boolean(directActivationId&&!navigator.onLine&&!messageAction&&composer.kind==="retry"&&offlineQueueCount>0&&offlineQueueCount<DIRECT_OUTBOX_LIMIT)
    if(!owner||owner.signal.aborted||inFlight.current||action==="send"&&((!draft.trim()&&messageAction?.kind!=="remove")||uncertain||(composer.kind!=="ready"&&!mayQueueOffline)||(Boolean(messageAction)&&!navigator.onLine))||action==="retry"&&composer.kind!=="retry")return
    if(action==="send"&&messageAction&&(!projectionValid||!sync||sync.hasMore))return
    if(action==="send"&&messageAction?.kind==="forward"&&forwardTarget!==peerId){await forwardToOther(forwardTarget);return}
    const eventId=action==="send"?Array.from(crypto.getRandomValues(new Uint8Array(16)),byte=>byte.toString(16).padStart(2,"0")).join(""):undefined
    if(eventId)attempt.current=eventId
    inFlight.current=true
    setBusy(true)
    setNotice("")
    setError("")
    try{
      const signal=AbortSignal.any([owner.signal,AbortSignal.timeout(20000)])
      const queueOffline=Boolean(directActivationId&&!navigator.onLine)
      if(queueOffline&&(!eventId||action!=="send"||messageAction))throw Error("Reconnect before sending message actions or retrying ciphertext.")
      const result=queueOffline&&directActivationId&&eventId?await queueOfflineDirectMessage(accountId,peerId,directActivationId,sessionIdentity,draft,eventId,signal):await sendExperimentalMessage(accountId,peerId,action==="send"?draft:undefined,{eventId,directActivationId,signal,directAction:action==="send"?messageAction:undefined,expectedPendingId:action==="retry"&&composer.kind==="retry"?composer.eventId:undefined})
      if(lifecycle.current===owner&&!owner.signal.aborted){
        setNotice(typeof result==="string"?result:result.message)
        if(action==="send"){setDraft("");setMessageAction(undefined);attempt.current=null;setUncertain(false)}
        if(typeof result!=="string"){setOfflineQueueCount(result.count);setComposer({kind:"retry",eventId:result.headId,queueCount:result.count})}
      }
    }catch{if(lifecycle.current===owner&&!owner.signal.aborted){
      if(action==="send")setUncertain(true)
      setComposer({kind:"blocked",reason:"Refreshing delivery state before another send."})
      setError("Encrypted operation did not return a confirmed receipt. Check the pending ciphertext before attempting another send. No plaintext fallback.")
    }}
    finally{inFlight.current=false;if(lifecycle.current===owner&&!owner.signal.aborted)setBusy(false)}
    if(lifecycle.current===owner&&!owner.signal.aborted)await refresh(true)
  }
  let projectionValid=true
  let displayed:ReturnType<typeof projectDirectSyncedPage<TestMessageView>>=[]
  try{
    displayed=directActivationId?projectDirectSyncedPage(messages,sync?.rows??[],projectionTime):messages.map(item=>({...item,edited:false,removed:false,actionLabel:undefined,replyPreview:undefined}))
  }catch{projectionValid=false}
  const canContinueOffline=Boolean(directActivationId&&offline&&!messageAction&&composer.kind==="retry"&&offlineQueueCount>0&&offlineQueueCount<DIRECT_OUTBOX_LIMIT)
  const actionReady=Boolean(directActivationId)&&projectionValid&&Boolean(sync&&!sync.hasMore)&&!offline&&!busy&&!uncertain&&composer.kind==="ready"&&!messageAction&&!draft.trim()
  function chooseAction(item:TestMessageView,kind:"reply"|"edit"|"remove"|"forward"){
    if(!actionReady||!item.reference||item.status!=="decrypted"||item.body===null||(kind==="forward"&&forwardResult?.uncertain))return
    if((kind==="edit"||kind==="remove")&&!item.outgoing)return
    setForwardTarget(peerId)
    setMessageAction(kind==="forward"?{kind}:{kind,target:item.reference})
    setDraft(kind==="edit"||kind==="forward"?item.body:"")
    setNotice("")
  }
  return <section aria-label={productionDirect?"End-to-end encrypted conversation":"Experimental encrypted conversation"} className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto bg-slate-50 dark:bg-zinc-950">
    <header className="shrink-0 space-y-1 border-b border-indigo-200 px-4 py-3 dark:border-indigo-900">
      <p className="text-sm font-semibold">{productionDirect?"End-to-end encrypted text":directActivationId?"Reserved direct ciphertext pilot":"Encrypted test conversation"} with {peerName}</p>
      <p className="text-xs text-gray-600 dark:text-gray-300">{productionDirect?"Text only. Up to 30 days and 2,048 messages. Keep your browser keys to read history.":directActivationId?"Restricted pilot only: synthetic text, up to 30-day retention and a 2,048-message quota (older pilot rows retain their original expiry). No production cutover. Foreground key maintenance runs at most once a minute; ambiguous operations require explicit recovery in Security settings. ":"Synthetic test text only. This isolated history is not the normal conversation. "}{productionDirect?" Compare devices and exchange keys in ":" Compare devices and exchange a test room key in "}<Link href="/dashboard/security" className="font-semibold text-indigo-600 underline dark:text-indigo-300">Security settings</Link> first. {productionDirect?"Plaintext remains blocked. Encrypted history refreshes every 30 seconds while visible.":directActivationId?"Plaintext remains blocked. Pilot history refreshes every 30 seconds while visible.":"Real chat encryption is inactive. Open test history refreshes on content-free realtime hints and every 30 seconds while visible."}</p>
    {directActivationId&&!productionDirect&&!offline&&<PilotHistoryReview accountId={accountId} peerId={peerId} activationId={directActivationId}/>}
    </header>
    {directActivationId&&<ReservedDraftNotice accountId={accountId} peerId={peerId}/>}
    {directActivationId&&<nav aria-label="Encrypted history pagination" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs dark:border-zinc-800">
      <button type="button" disabled={busy||page.number===1} onClick={()=>{const stack=[...previousCursors.current];const previous=stack.pop();if(previous!==undefined)void refresh(true,previous,stack)}} className="rounded-lg border px-3 py-2 disabled:opacity-50">Previous page</button>
      <span>Page {page.number}</span>
      <button type="button" disabled={busy||!page.hasMore} onClick={()=>void refresh(true,page.nextAfter,[...previousCursors.current,cursor.current])} className="rounded-lg border px-3 py-2 disabled:opacity-50">Next page</button>
    </nav>}
    {directActivationId&&<div className="shrink-0 space-y-1 border-b px-4 py-2 text-xs dark:border-zinc-800" role="status">
      <p>{!projectionValid?"Conflicting history identity. Resynchronize before viewing messages.":syncNotice||(!sync?"History changes not synchronized yet.":sync.hasMore?"Synchronizing encrypted changes across pages. Some changes may not appear yet.":"Caught up with retained ciphertext at the last scan. "+(sync.rows.some(row=>row.status==="unavailable")?"Some events could not be decrypted.":"Verified changes applied across synchronized pages."))}{offline?" · Offline snapshot":""}</p>
      <div className="flex flex-wrap gap-3">
        <button type="button" disabled={busy||offline} onClick={()=>void refresh(true)} className="underline disabled:opacity-50">Synchronize next history window</button>
        <button type="button" disabled={busy||offline} onClick={()=>void refresh(true,undefined,undefined,true)} className="underline disabled:opacity-50">Rescan retained history</button>
      </div>
    </div>}
    <div aria-label={productionDirect?"Encrypted history":"Encrypted test history"} className="min-h-40 flex-1 space-y-3 overflow-auto px-4 py-4">
      {!messages.length&&<p className="text-center text-xs text-gray-500">{directActivationId&&page.hasMore?"No ciphertext addressed to this device on this page. Continue to the next page.":"No messages available on this page."}</p>}
      {displayed.map(item=><article key={item.id} className={item.outgoing?"ml-auto w-fit max-w-[85%] rounded-2xl bg-indigo-600 px-4 py-3 text-white":"mr-auto w-fit max-w-[85%] rounded-2xl border bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900"}>
        <p className="text-xs font-medium">{item.outgoing?"You":"Peer"} · {item.status==="decrypted"?"Locally decrypted":"Unavailable"}</p>
        {item.actionLabel&&<p className="mt-1 text-xs opacity-80">{item.actionLabel}</p>}
        {item.replyPreview&&<p className="mt-1 border-l-2 pl-2 text-xs opacity-80 break-words">{item.replyPreview}</p>}
        {item.importedAt!==undefined&&<p className="text-xs font-semibold">Historical copy · {new Date(item.importedAt).toISOString()} · Original authorship unverified</p>}
        <p className="mt-1 whitespace-pre-wrap break-words text-sm">{item.removed?"Message removed in synchronized history":item.body??(item.status==="decrypted"?"":"Encrypted message unavailable: the key is missing or the sending device is unverified or revoked.")}{item.edited&&!item.removed&&<span className="ml-2 text-xs opacity-75">(edited)</span>}</p>
        {directActivationId && item.priorConfirmation && !item.removed && !item.edited &&
          <EarlierMessageConfirmation mode={item.priorConfirmation} disabled={busy||offline}
            onConfirm={async(code,signal)=>{
              const result=await confirmEarlierMessage(accountId,peerId,directActivationId,cursor.current,item.id,item.priorConfirmation!,code,signal)
              if (item.priorConfirmation==="obtain" && !signal.aborted) void refresh(true,undefined,undefined,true)
              return result
            }}/>}
        {actionReady&&item.reference&&item.status==="decrypted"&&!item.removed&&item.body!==null&&(!item.action||item.action.kind==="reply"||item.action.kind==="forward")&&<div className="mt-2 flex flex-wrap gap-3 text-xs font-medium">
          <button type="button" onClick={()=>chooseAction(item,"reply")}>Reply</button>
          <button type="button" disabled={forwardResult?.uncertain===true} onClick={()=>chooseAction(item,"forward")}>Forward copy</button>
          {item.outgoing&&<><button type="button" onClick={()=>chooseAction(item,"edit")}>Edit</button><button type="button" onClick={()=>chooseAction(item,"remove")}>Remove</button></>}
        </div>}
      </article>)}
    </div>
    <form aria-busy={busy} className="shrink-0 space-y-2 border-t bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900" onSubmit={event=>{event.preventDefault();void act("send")}}>
      {error&&<p role="alert" className="text-xs text-rose-600 dark:text-rose-300">{error}</p>}
      {maintenanceNotice&&<p role="status" className="text-xs text-gray-600 dark:text-gray-300">{maintenanceNotice}</p>}
      {notice&&<p role="status" className="text-xs text-gray-600 dark:text-gray-300">{notice}</p>}
      <div role="status" className="rounded-lg border px-3 py-2 text-xs dark:border-zinc-700">
        {composer.kind==="ready"?(productionDirect?"Ready for encrypted text.":directActivationId?"Ready for synthetic direct pilot text.":"Ready for encrypted test text."):composer.kind==="retry"?directActivationId?("Encrypted outbox: "+(composer.queueCount??1)+" pending. Choose Retry encrypted message to send the oldest one."): "An encrypted message is pending. Retry the exact saved ciphertext before composing another.":composer.reason}
      </div>
      {directActivationId&&composer.kind==="blocked"&&composer.blockedHead&&
        <BlockedDelivery key={composer.blockedHead.fingerprint} head={composer.blockedHead} disabled={busy||offline}
          onConfirm={head=>void resolveDelivery(head,"hold")}/>}
      {directActivationId&&composer.held?.length?<details className="rounded-lg border px-3 py-2 text-xs">
        <summary className="cursor-pointer">Set aside on this browser ({composer.held.length})</summary>
        <p className="mt-2">Delivery is unknown. Checking a receipt never sends the message again. Local copies expire after 30 days.</p>
        {composer.held.map(item=><div key={item.fingerprint} className="flex flex-wrap items-center justify-between gap-2">
          <span>{new Date(item.createdAt).toLocaleString()} · {item.eventId.slice(-8)}</span>
          <button type="button" disabled={busy||offline} onClick={()=>void resolveDelivery(item,"check")} className="min-h-[44px] underline disabled:opacity-50">Check receipt</button>
        </div>)}
      </details>:null}
      {directActivationId&&offline&&<p role="status" className="text-xs text-amber-700 dark:text-amber-300">Offline. Up to {DIRECT_OUTBOX_LIMIT} messages may be encrypted using a recent verified session. After reconnecting, choose Retry encrypted message for each queued message.</p>}
      {uncertain&&<p role="alert" className="text-xs text-amber-700 dark:text-amber-300">Delivery of this draft is uncertain. Review history and pending status before editing it or starting a new message.</p>}
      {directActivationId&&<p className="text-xs text-gray-500">Encrypted changes are append-only. Changes apply across synchronized verified history; removal is not permanent erasure. Unreadable or unsynchronized events may contain additional changes.</p>}
      {forwardResult&&<p role="status" className="text-xs"><Link href={"/dashboard/chats/"+encodeURIComponent([accountId,forwardResult.peerId].sort().join("--"))} className="font-semibold underline">{forwardResult.uncertain?"Open destination to reconcile forwarding":"Open destination conversation"}</Link></p>}
      {messageAction&&<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
        <span>{messageAction.kind==="remove"?"Confirm removal from the local history view (original ciphertext remains)":messageAction.kind==="forward"?"Forward a new encrypted copy to the selected conversation":messageAction.kind==="edit"?"Send an encrypted edit":"Send an encrypted reply"}{offline?" · Reconnect to send":""}</span>
        <button type="button" disabled={busy||uncertain} onClick={()=>{setMessageAction(undefined);setDraft("")}}>Cancel action</button>
        {messageAction.kind==="forward"&&<div className="w-full space-y-1">
          <label htmlFor="direct-forward-destination">Destination</label>
          <select id="direct-forward-destination" disabled={busy||uncertain||offline} value={forwardTarget} onChange={event=>setForwardTarget(event.target.value)} className="w-full rounded-lg border bg-transparent p-2">
            <option value={peerId}>{peerName} (current conversation)</option>
            {forwardFriends.map(friend=><option key={friend.id} value={friend.id}>{friend.name}</option>)}
          </select>
          <p>{forwardListNotice} The destination must be online-authorized and have a prepared native session.</p>
        </div>}
      </div>}
      <div className="flex items-center justify-between"><label htmlFor="main-chat-test-message" className="block text-xs font-semibold">{productionDirect?"Encrypted message":"Synthetic test message"}</label><span className="text-xs text-gray-500">{draft.length}/500</span></div>
      <textarea id="main-chat-test-message" autoComplete="off" required={messageAction?.kind!=="remove"} maxLength={500} rows={2} value={draft} disabled={busy||(composer.kind==="retry"&&!canContinueOffline)||messageAction?.kind==="remove"||(Boolean(directActivationId)&&uncertain)} onChange={e=>{setDraft(e.target.value);attempt.current=null;setUncertain(false)}} className="w-full rounded-xl border border-gray-300 bg-transparent p-3 text-sm dark:border-zinc-700"/>
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy||uncertain||(composer.kind!=="ready"&&!canContinueOffline)||(!draft.trim()&&messageAction?.kind!=="remove")||(Boolean(messageAction)&&(offline||!projectionValid||!sync||sync.hasMore))} className="min-h-[44px] rounded-xl bg-indigo-600 px-4 text-sm font-semibold text-white disabled:opacity-50">{messageAction?.kind==="remove"?"Confirm encrypted removal":messageAction?.kind==="edit"?"Send encrypted edit":messageAction?.kind==="reply"?"Send encrypted reply":messageAction?.kind==="forward"?"Send forwarded copy":directActivationId?(offline?"Encrypt and queue offline":productionDirect?"Encrypt and send":"Encrypt and send pilot message"):"Encrypt and send test message"}</button>
        <button type="button" disabled={busy||composer.kind!=="retry"||(Boolean(directActivationId)&&offline)} onClick={()=>void act("retry")} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Retry encrypted message</button>
        <button type="button" disabled={busy} onClick={()=>void act("history")} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Retrieve and decrypt history</button>
      </div>
    </form>
  </section>
}


function BlockedDelivery({head,disabled,onConfirm}:{
  head:BlockedDirectHead;disabled:boolean;onConfirm:(head:BlockedDirectHead)=>void
}){
  const [confirmed,setConfirmed]=useState(false)
  return <div className="space-y-2 rounded-lg border border-amber-500 p-3 text-xs">
    <p className="font-semibold">Oldest queued message · {new Date(head.createdAt).toLocaleString()} · {head.eventId.slice(-8)}</p>
    <p>This message may already have arrived. Check history first. Setting it aside stops retries permanently and lets later messages proceed. This browser keeps an encrypted copy for receipt checks for up to 30 days.</p>
    <label className="flex items-start gap-2">
      <input type="checkbox" disabled={disabled} checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/>
      I understand that this message might never arrive. Stop retrying this message only.
    </label>
    <button type="button" disabled={!confirmed||disabled} className="min-h-[44px] rounded-xl border px-3 font-semibold disabled:opacity-50"
      onClick={()=>{setConfirmed(false);onConfirm(head)}}>Check receipt and set aside if unknown</button>
  </div>
}

function EarlierMessageConfirmation({mode,disabled,onConfirm}:{
  mode:"issue"|"obtain"; disabled:boolean; onConfirm:(code:string,signal:AbortSignal)=>Promise<string>
}) {
  const [code,setCode]=useState("")
  const [notice,setNotice]=useState("")
  const [working,setWorking]=useState(false)
  const controller=useRef<AbortController|null>(null)
  useEffect(()=>()=>controller.current?.abort(),[])
  const issue=mode==="issue"
  async function confirmEarlier(){
    if(disabled||controller.current)return
    const attempt=new AbortController()
    controller.current=attempt
    setWorking(true)
    setNotice("")
    try{
      const result=await onConfirm(code,AbortSignal.any([attempt.signal,AbortSignal.timeout(20000)]))
      if(attempt.signal.aborted)return
      if(issue)setCode(result)
      else {setCode("");setNotice("Confirmed. Refresh history if the message is still unavailable.")}
    }catch{
      if(!attempt.signal.aborted)setNotice(issue?"Use the original sending browser and try again.":"Check the message, original devices and confirmation, then try again.")
    }finally{
      if(!attempt.signal.aborted)setWorking(false)
      controller.current=null
    }
  }
  return <details className="mt-2 max-w-full text-xs" onToggle={event=>{
    if(!event.currentTarget.open){controller.current?.abort();controller.current=null;setCode("");setNotice("");setWorking(false)}
  }}>
    <summary className="cursor-pointer underline">{issue?"Confirm this earlier message":"Recover this earlier message"}</summary>
    <p className="my-2">{issue?"Give this confirmation only to the intended recipient through a separate trusted channel. It covers this message only.":"Ask the sender to confirm this exact message on their original browser. You still need your original device keys."}</p>
    {(!issue||code)&&<textarea rows={3} aria-label="Earlier message confirmation" maxLength={86}
      autoComplete="off" spellCheck={false} readOnly={issue} value={code}
      onChange={event=>setCode(event.target.value.trim())}
      className="w-full rounded border bg-white p-2 font-mono text-xs text-gray-900"/>}
    {(!issue||!code)&&<button type="button" className="min-h-11 underline disabled:opacity-60" onClick={()=>void confirmEarlier()}
      disabled={disabled||working||(!issue&&code.length!==86)}>{issue?"Create confirmation":"Verify and restore this message"}</button>}
    {notice&&<p role="status">{notice}</p>}
  </details>
}

function PilotHistoryReview({accountId,peerId,activationId}:{accountId:string;peerId:string;activationId:string}){
  const dialog=useRef<HTMLDialogElement>(null)
  const request=useRef<AbortController|null>(null)
  const [enabled,setEnabled]=useState(false)
  const [review,setReview]=useState<LegacyReview|null>(null)
  const [notice,setNotice]=useState("")
  const [busy,setBusy]=useState(false)
  const [checked,setChecked]=useState(false)
  const [delivery,setDelivery]=useState<{id:string;message:string}|null>(null)
  const reset=useCallback(()=>{
    request.current?.abort()
    request.current=null
    setReview(null)
    setDelivery(null)
    setChecked(false)
    setBusy(false)
    setNotice("")
    dialog.current?.close()
  },[])
  useEffect(()=>{
    setEnabled(location.origin==="https://chatplus-git-staging-soumya100s-projects.vercel.app")
    const hide=()=>{if(document.hidden)reset()}
    document.addEventListener("visibilitychange",hide)
    window.addEventListener("pagehide",reset)
    return ()=>{
      request.current?.abort()
      document.removeEventListener("visibilitychange",hide)
      window.removeEventListener("pagehide",reset)
    }
  },[reset])
  useEffect(()=>{
    if(!review)return
    const timer=window.setTimeout(()=>{
      reset()
      setNotice("Review expired. Reopen to check current approval status.")
    },Math.max(0,review.batch.expiresAt-Date.now()))
    return ()=>window.clearTimeout(timer)
  },[review,reset])
  const recoveryCursor=useRef("")
  async function recover(){
    if(request.current||review||document.hidden)return
    const controller=new AbortController()
    request.current=controller
    setBusy(true)
    setNotice("Checking encrypted copies on this browser…")
    try{
      const counts=await recoverPilotReceipts(accountId,peerId,activationId,controller.signal,recoveryCursor.current)
      if(controller.signal.aborted)return
      recoveryCursor.current=counts.next
      const {accepted,pending,reserved,unchecked}=counts
      setNotice(accepted+pending+reserved+unchecked===0?"No migration records on this browser.":
        accepted+" accepted, "+pending+" uncertain, "+reserved+" interrupted before sending."+
        (unchecked?" "+unchecked+" still unchecked. Check again to continue.":""))
    }catch{
      if(!controller.signal.aborted)setNotice("Could not finish checking receipts. No copies were sent.")
    }finally{
      if(request.current===controller){request.current=null;setBusy(false)}
    }
  }
  async function checkDelivery(id:string,send=false){
    if(!review||request.current||document.hidden)return
    const controller=new AbortController()
    request.current=controller
    setBusy(true)
    setDelivery({id,message:send?"Encrypting and checking delivery…":"Checking receipt…"})
    try{
      const state=await (send?deliverPilotHistory:reconcilePilotHistory)(accountId,peerId,activationId,review,id,controller.signal)
      const labels={
        missing:"No migration record on this browser.",
        reserved:"Encryption was interrupted. Automatic retry is blocked.",
        pending:"Delivery is uncertain. The encrypted copy is still saved.",
        accepted:"The server accepted the encrypted copy.",
      }
      if(!controller.signal.aborted)setDelivery({id,message:labels[state]})
    }catch{
      if(!controller.signal.aborted)setDelivery({id,message:send?"Delivery not confirmed. Check the receipt before continuing.":"Unable to verify delivery. No message was sent."})
    }finally{
      if(request.current===controller){request.current=null;setBusy(false)}
    }
  }
  async function run(confirm:boolean){
    if(request.current||document.hidden||(confirm&&(!checked||!review||review.approvedByMe)))return
    const controller=new AbortController()
    request.current=controller
    setBusy(true)
    setNotice("")
    try{
      const next=await reviewPilotHistory(accountId,peerId,activationId,controller.signal,confirm&&review?review:undefined)
      if(controller.signal.aborted||document.hidden)return
      setReview(next)
      setChecked(false)
      if(!dialog.current?.open)dialog.current?.showModal()
    }catch{
      if(!controller.signal.aborted){
        reset()
        setNotice(confirm?"Approval status unknown. Reopen to check before trying again.":"Review unavailable. Check the staging challenge and verified devices.")
      }
    }finally{
      if(request.current===controller){request.current=null;setBusy(false)}
    }
  }
  if(!enabled)return null
  return <div className="text-xs">
    <button type="button" className="font-semibold underline" disabled={busy} onClick={()=>void run(false)}>Review staging history</button>
    <button type="button" className="ml-3 font-semibold underline" disabled={busy} onClick={()=>void recover()}>Check interrupted deliveries</button>
    <span role="status" className="ml-2">{notice}</span>
    <dialog ref={dialog} onCancel={reset} aria-labelledby="pilot-review-title" className="m-auto w-[94vw] max-w-lg rounded-xl bg-white p-5 text-sm text-zinc-900 shadow-xl backdrop:bg-black/50 dark:bg-zinc-900 dark:text-white">
      {review&&<>
        <h2 id="pilot-review-title" className="text-lg font-semibold">Review {review.manifest.length} staging messages</h2>
        <p className="my-2">These older messages came from the server. Encryption cannot verify their original authors. {review.deliveryReady?"Send a copy of your own message to this pilot room. The original stays in place.":"Signing records approval only. No messages will move."}</p>
        <p>Peer <bdi>{peerId}</bdi> · {review.approvedByPeer?"Approved":"Awaiting approval"}</p>
        <ol aria-label="Original messages" tabIndex={0} className="my-3 max-h-[40vh] divide-y overflow-auto rounded-lg border px-3">
          {review.manifest.map(row=><li className="py-2" key={row.id}>
            <div className="text-xs font-semibold">{row.senderId===accountId?"You":"Peer"} · {new Date(row.timestamp).toISOString()}</div>
            <bdi className="block whitespace-pre-wrap break-words">{row.text}</bdi>
            {row.senderId===accountId&&review.approvedByMe&&review.approvedByPeer&&<>
              {review.deliveryReady&&<button type="button" className="mr-3 mt-2 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50" disabled={busy} onClick={()=>void checkDelivery(row.id,true)}>Send encrypted copy</button>}
              <button type="button" className="mt-1 text-xs font-semibold underline" disabled={busy} onClick={()=>void checkDelivery(row.id)}>Check delivery receipt</button>
              {delivery?.id===row.id&&<p role="status" className="text-xs">{delivery.message}</p>}
            </>}
          </li>)}
        </ol>
        {review.approvedByMe?<p role="status">Your device approval is recorded.</p>:<label className="flex items-start gap-2">
          <input type="checkbox" disabled={busy} checked={checked} onChange={e=>setChecked(e.target.checked)}/>I reviewed every message and approve this staging batch.
        </label>}
        <div className="mt-4 flex justify-end gap-3">
          <button type="button" className="rounded-lg border px-4 py-2" onClick={reset}>Close</button>
          {!review.approvedByMe&&<button type="button" className="rounded-lg bg-indigo-600 px-4 py-2 text-white disabled:opacity-50" disabled={busy||!checked} onClick={()=>void run(true)}>{busy?"Checking approval…":"Sign approval"}</button>}
        </div>
      </>}
    </dialog>
  </div>
}
