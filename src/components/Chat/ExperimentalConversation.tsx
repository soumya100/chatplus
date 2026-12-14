"use client"

import {useCallback,useEffect,useRef,useState} from "react"
import {useSession} from "next-auth/react"
import {pusherClient} from "@/lib/pusher"
import {e2eeWakeupChannel,e2eeWakeupSchema,E2EE_WAKEUP_EVENT} from "@/lib/e2ee/wakeup-contract"
import {sasSessionIdentity} from "@/lib/e2ee/sas-contract"
import Link from "next/link"
import {inspectExperimentalComposer,readExperimentalMessages,readDirectMessagePage,sendExperimentalMessage,maintainDirectSession,queueOfflineDirectMessage,reconcileDirectPending,clearOfflineDirectGrant,type TestMessageView} from "@/lib/e2ee/browser-enrollment"
import {projectDirectPage,type DirectAction} from "@/lib/e2ee/direct-message-actions"
import {matchesPendingDraft,type ExperimentalComposerState} from "@/lib/e2ee/experimental-composer-state"

type Props={accountId:string;peerId:string;peerName:string;directActivationId?:string}
export default function ExperimentalConversation(props:Props){
  const {data:session,status}=useSession()
  const user=session?.user
  const identity=status==="authenticated"&&user?.id===props.accountId?sasSessionIdentity(user.id,user.authVersion,user.authenticatedAt,user.mfaPending??false):null
  if(!identity)return <p role="status" className="p-4 text-sm">Encrypted test session unavailable.</p>
  return <ActiveExperimentalConversation key={JSON.stringify([identity,props.peerId,props.directActivationId||"test"])} {...props} sessionIdentity={identity}/>
}
function ActiveExperimentalConversation({accountId,peerId,peerName,directActivationId,sessionIdentity}:Props&{sessionIdentity:string}){
  const [messages,setMessages]=useState<TestMessageView[]>([])
  const [draft,setDraft]=useState("")
  const [messageAction,setMessageAction]=useState<DirectAction|undefined>()
  const [offline,setOffline]=useState(false)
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
  const refresh=useCallback(async(manual=false,requestedCursor?:number,requestedStack?:number[])=>{
    const owner=lifecycle.current
    if(!owner||owner.signal.aborted||inFlight.current||(!manual&&document.visibilityState!=="visible"))return
    if(directActivationId&&!navigator.onLine){setOffline(true);return}
    setOffline(false)
    if(!manual&&Date.now()-lastRead.current<5000)return
    lastRead.current=Date.now()
    inFlight.current=true
    setBusy(true)
    try{
      if(directActivationId&&navigator.onLine&&Date.now()-lastDeliveryCheck.current>=60000){
        lastDeliveryCheck.current=Date.now()
        try{
          const signal=AbortSignal.any([owner.signal,AbortSignal.timeout(15000)])
          const state=await reconcileDirectPending(accountId,peerId,directActivationId,signal)
          if(state.state==="unknown"){
            // Reuse the stored event only after current roster authorization.
            const ready=await inspectExperimentalComposer(accountId,peerId,signal,directActivationId)
            if(ready.kind==="retry"&&ready.eventId===state.eventId)await sendExperimentalMessage(accountId,peerId,undefined,{directActivationId,signal,expectedPendingId:state.eventId})
            else throw Error("Queued message requires explicit recovery.")
          }
          if(state.state!=="none"&&lifecycle.current===owner&&!owner.signal.aborted){
            setNotice("Queued ciphertext accepted by the server. Recipient decryption is not confirmed.")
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
        if(lifecycle.current===owner&&!owner.signal.aborted){
          cursor.current=requested
          if(requestedStack)previousCursors.current=requestedStack
          setMessages(next.messages)
          setPage({number:previousCursors.current.length+1,nextAfter:next.nextAfter,hasMore:next.hasMore})
        }
      }else{
        const next=await readExperimentalMessages(accountId,peerId,signal)
        if(lifecycle.current===owner&&!owner.signal.aborted)setMessages(next)
      }
      const readiness=await inspectExperimentalComposer(accountId,peerId,AbortSignal.any([owner.signal,AbortSignal.timeout(15000)]),directActivationId)
      if(lifecycle.current===owner&&!owner.signal.aborted){
        setComposer(readiness)
        if(matchesPendingDraft(readiness,attempt.current)){
          setDraft("")
          setMessageAction(undefined)
          attempt.current=null
          setUncertain(false)
          setNotice("Your ciphertext was saved locally. Retry the existing encrypted message; do not compose it again.")
        }
      }
    }catch{
      if(lifecycle.current===owner&&!owner.signal.aborted){
        setMessages([])
        setPage(p=>({...p,hasMore:false}))
        setComposer({kind:"blocked",reason:"Unable to verify encrypted composer readiness. Refresh or check Security settings."})
        setError("Encrypted test history or readiness unavailable. Retry after checking your device and session.")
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
      window.removeEventListener("focus",schedule)
      document.removeEventListener("visibilitychange",schedule)
      try{channel?.unbind(E2EE_WAKEUP_EVENT,wake);channel?.unbind("pusher:subscription_succeeded",schedule);if(channel&&name)pusherClient.unsubscribe(name)}catch{}
    }
  },[accountId,peerId,directActivationId,refresh])
  async function act(action:"send"|"retry"|"history"){
    if(action==="history"){await refresh(true);return}
    if(directActivationId&&!navigator.onLine&&action==="retry")return
    const owner=lifecycle.current
    if(!owner||owner.signal.aborted||inFlight.current||action==="send"&&((!draft.trim()&&messageAction?.kind!=="remove")||uncertain||composer.kind!=="ready"||(Boolean(messageAction)&&!navigator.onLine))||action==="retry"&&composer.kind!=="retry")return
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
        setNotice(result)
        if(action==="send"){setDraft("");setMessageAction(undefined);attempt.current=null;setUncertain(false)}
        if(queueOffline&&eventId)setComposer({kind:"retry",eventId})
      }
    }catch{if(lifecycle.current===owner&&!owner.signal.aborted){
      if(action==="send")setUncertain(true)
      setComposer({kind:"blocked",reason:"Refreshing delivery state before another send."})
      setError("Encrypted test operation did not return a confirmed receipt. Check the pending ciphertext before attempting another send. No plaintext fallback.")
    }}
    finally{inFlight.current=false;if(lifecycle.current===owner&&!owner.signal.aborted)setBusy(false)}
    if(lifecycle.current===owner&&!owner.signal.aborted)await refresh(true)
  }
  const displayed=directActivationId?projectDirectPage(messages):messages.map(item=>({...item,edited:false,removed:false,actionLabel:undefined,replyPreview:undefined}))
  const actionReady=Boolean(directActivationId)&&!offline&&!busy&&!uncertain&&composer.kind==="ready"&&!messageAction&&!draft.trim()
  function chooseAction(item:TestMessageView,kind:"reply"|"edit"|"remove"|"forward"){
    if(!actionReady||!item.reference||item.status!=="decrypted"||item.body===null)return
    if((kind==="edit"||kind==="remove")&&!item.outgoing)return
    setMessageAction(kind==="forward"?{kind}:{kind,target:item.reference})
    setDraft(kind==="edit"||kind==="forward"?item.body:"")
    setNotice("")
  }
  return <section aria-label="Experimental encrypted conversation" className="flex min-h-0 flex-1 flex-col overflow-hidden bg-slate-50 dark:bg-zinc-950">
    <header className="shrink-0 space-y-1 border-b border-indigo-200 px-4 py-3 dark:border-indigo-900">
      <p className="text-sm font-semibold">{directActivationId?"Reserved direct ciphertext pilot":"Encrypted test conversation"} with {peerName}</p>
      <p className="text-xs text-gray-600 dark:text-gray-300">{directActivationId?"Restricted pilot only: synthetic text, up to 30-day retention and a 2,048-message quota (older pilot rows retain their original expiry). No production cutover. Foreground key maintenance runs at most once a minute; ambiguous operations require explicit recovery in Security settings. ":"Synthetic test text only. This isolated history is not the normal conversation. "} Compare devices and exchange a test room key in <Link href="/dashboard/security" className="font-semibold text-indigo-600 underline dark:text-indigo-300">Security settings</Link> first. {directActivationId?"Plaintext remains blocked. Pilot history refreshes every 30 seconds while visible.":"Real chat encryption is inactive. Open test history refreshes on content-free realtime hints and every 30 seconds while visible."}</p>
    </header>
    {directActivationId&&<nav aria-label="Encrypted history pagination" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs dark:border-zinc-800">
      <button type="button" disabled={busy||page.number===1} onClick={()=>{const stack=[...previousCursors.current];const previous=stack.pop();if(previous!==undefined)void refresh(true,previous,stack)}} className="rounded-lg border px-3 py-2 disabled:opacity-50">Previous page</button>
      <span>Page {page.number}</span>
      <button type="button" disabled={busy||!page.hasMore} onClick={()=>void refresh(true,page.nextAfter,[...previousCursors.current,cursor.current])} className="rounded-lg border px-3 py-2 disabled:opacity-50">Next page</button>
    </nav>}
    <div aria-label="Encrypted test history" className="min-h-0 flex-1 space-y-3 overflow-auto px-4 py-4">
      {!messages.length&&<p className="text-center text-xs text-gray-500">{directActivationId&&page.hasMore?"No ciphertext addressed to this device on this page. Continue to the next page.":"No messages available on this page."}</p>}
      {displayed.map(item=><article key={item.id} className={item.outgoing?"ml-auto w-fit max-w-[85%] rounded-2xl bg-indigo-600 px-4 py-3 text-white":"mr-auto w-fit max-w-[85%] rounded-2xl border bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900"}>
        <p className="text-xs font-medium">{item.outgoing?"You":"Peer"} · {item.status==="decrypted"?"Locally decrypted":"Unavailable"}</p>
        {item.actionLabel&&<p className="mt-1 text-xs opacity-80">{item.actionLabel}</p>}
        {item.replyPreview&&<p className="mt-1 border-l-2 pl-2 text-xs opacity-80 break-words">{item.replyPreview}</p>}
        <p className="mt-1 whitespace-pre-wrap break-words text-sm">{item.removed?"Message removed on this page":item.body??(item.status==="decrypted"?"":"Encrypted message unavailable: missing key or unverified sender.")}{item.edited&&!item.removed&&<span className="ml-2 text-xs opacity-75">(edited)</span>}</p>
        {actionReady&&item.reference&&item.status==="decrypted"&&!item.removed&&item.body!==null&&(!item.action||item.action.kind==="reply"||item.action.kind==="forward")&&<div className="mt-2 flex flex-wrap gap-3 text-xs font-medium">
          <button type="button" onClick={()=>chooseAction(item,"reply")}>Reply</button>
          <button type="button" onClick={()=>chooseAction(item,"forward")}>Forward copy</button>
          {item.outgoing&&<><button type="button" onClick={()=>chooseAction(item,"edit")}>Edit</button><button type="button" onClick={()=>chooseAction(item,"remove")}>Remove</button></>}
        </div>}
      </article>)}
    </div>
    <form aria-busy={busy} className="shrink-0 space-y-2 border-t bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900" onSubmit={event=>{event.preventDefault();void act("send")}}>
      {error&&<p role="alert" className="text-xs text-rose-600 dark:text-rose-300">{error}</p>}
      {maintenanceNotice&&<p role="status" className="text-xs text-gray-600 dark:text-gray-300">{maintenanceNotice}</p>}
      {notice&&<p role="status" className="text-xs text-gray-600 dark:text-gray-300">{notice}</p>}
      <div role="status" className="rounded-lg border px-3 py-2 text-xs dark:border-zinc-700">
        {composer.kind==="ready"?(directActivationId?"Ready for synthetic direct pilot text.":"Ready for encrypted test text."):composer.kind==="retry"?"An encrypted message is pending. Retry the exact saved ciphertext before composing another.":composer.reason}
      </div>
      {directActivationId&&offline&&<p role="status" className="text-xs text-amber-700 dark:text-amber-300">Offline. One message may be encrypted using a recent verified session; sending requires reconnect. Unsent text is not stored.</p>}
      {uncertain&&<p role="alert" className="text-xs text-amber-700 dark:text-amber-300">Delivery of this draft is uncertain. Review history and pending status before editing it or starting a new message.</p>}
      {directActivationId&&<p className="text-xs text-gray-500">Encrypted changes are append-only. Changes apply to verified originals on the current page only; removal is not permanent erasure.</p>}
      {messageAction&&<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
        <span>{messageAction.kind==="remove"?"Confirm removal from the local history view (original ciphertext remains)":messageAction.kind==="forward"?"Forward a copy into this pilot conversation":messageAction.kind==="edit"?"Send an encrypted edit":"Send an encrypted reply"}{offline?" · Reconnect to send":""}</span>
        <button type="button" disabled={busy||uncertain} onClick={()=>{setMessageAction(undefined);setDraft("")}}>Cancel action</button>
      </div>}
      <div className="flex items-center justify-between"><label htmlFor="main-chat-test-message" className="block text-xs font-semibold">Synthetic test message</label><span className="text-xs text-gray-500">{draft.length}/500</span></div>
      <textarea id="main-chat-test-message" autoComplete="off" required={messageAction?.kind!=="remove"} maxLength={500} rows={2} value={draft} disabled={busy||composer.kind==="retry"||messageAction?.kind==="remove"||(Boolean(directActivationId)&&uncertain)} onChange={e=>{setDraft(e.target.value);attempt.current=null;setUncertain(false)}} className="w-full rounded-xl border border-gray-300 bg-transparent p-3 text-sm dark:border-zinc-700"/>
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy||uncertain||composer.kind!=="ready"||(!draft.trim()&&messageAction?.kind!=="remove")||(Boolean(messageAction)&&offline)} className="min-h-[44px] rounded-xl bg-indigo-600 px-4 text-sm font-semibold text-white disabled:opacity-50">{messageAction?.kind==="remove"?"Confirm encrypted removal":messageAction?.kind==="edit"?"Send encrypted edit":messageAction?.kind==="reply"?"Send encrypted reply":messageAction?.kind==="forward"?"Send forwarded copy":directActivationId?(offline?"Encrypt and queue offline":"Encrypt and send pilot message"):"Encrypt and send test message"}</button>
        <button type="button" disabled={busy||composer.kind!=="retry"||(Boolean(directActivationId)&&offline)} onClick={()=>void act("retry")} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Retry encrypted message</button>
        <button type="button" disabled={busy} onClick={()=>void act("history")} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Retrieve and decrypt history</button>
      </div>
    </form>
  </section>
}
