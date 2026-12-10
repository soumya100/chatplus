"use client"

import {useState} from "react"
import Link from "next/link"
import {readExperimentalMessages,sendExperimentalMessage,type TestMessageView} from "@/lib/e2ee/browser-enrollment"

export default function ExperimentalConversation({accountId,peerId,peerName}:{accountId:string;peerId:string;peerName:string}){
  const [messages,setMessages]=useState<TestMessageView[]>([])
  const [draft,setDraft]=useState("")
  const [busy,setBusy]=useState(false)
  const [notice,setNotice]=useState("")
  const [error,setError]=useState("")
  async function act(action:"send"|"retry"|"history"){
    if(busy||action==="send"&&!draft.trim())return
    setBusy(true)
    setNotice("")
    setError("")
    try{
      if(action==="history")setMessages(await readExperimentalMessages(accountId,peerId))
      else{
        setNotice(await sendExperimentalMessage(accountId,peerId,action==="send"?draft:undefined))
        if(action==="send")setDraft("")
      }
    }catch{setError("Encrypted test operation failed. Check device comparison, test room-key exchange and pending retry in Security settings. No plaintext fallback.")}
    finally{setBusy(false)}
  }
  return <section aria-label="Experimental encrypted conversation" className="flex min-h-0 flex-1 flex-col overflow-hidden bg-slate-50 dark:bg-zinc-950">
    <header className="shrink-0 space-y-1 border-b border-indigo-200 px-4 py-3 dark:border-indigo-900">
      <p className="text-sm font-semibold">Encrypted test conversation with {peerName}</p>
      <p className="text-xs text-gray-600 dark:text-gray-300">Synthetic test text only. This isolated history is not the normal conversation. Compare devices and exchange a test room key in <Link href="/dashboard/security" className="font-semibold text-indigo-600 underline dark:text-indigo-300">Security settings</Link> first. Real chat encryption is inactive.</p>
    </header>
    <div aria-label="Encrypted test history" className="min-h-0 flex-1 space-y-3 overflow-auto px-4 py-4">
      {!messages.length&&<p className="text-center text-xs text-gray-500">Retrieve test history to decrypt locally.</p>}
      {messages.map(item=><article key={item.id} className={item.outgoing?"ml-auto w-fit max-w-[85%] rounded-2xl bg-indigo-600 px-4 py-3 text-white":"mr-auto w-fit max-w-[85%] rounded-2xl border bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900"}>
        <p className="text-xs font-medium">{item.outgoing?"You":"Peer"} · {item.status==="decrypted"?"Locally decrypted":"Unavailable"}</p>
        <p className="mt-1 whitespace-pre-wrap break-words text-sm">{item.body??"Encrypted message unavailable: missing key or unverified sender."}</p>
      </article>)}
    </div>
    <form aria-busy={busy} className="shrink-0 space-y-2 border-t bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900" onSubmit={event=>{event.preventDefault();void act("send")}}>
      {error&&<p role="alert" className="text-xs text-rose-600 dark:text-rose-300">{error}</p>}
      {notice&&<p role="status" className="text-xs text-gray-600 dark:text-gray-300">{notice}</p>}
      <label htmlFor="main-chat-test-message" className="block text-xs font-semibold">Synthetic test message</label>
      <textarea id="main-chat-test-message" autoComplete="off" required maxLength={500} rows={2} value={draft} disabled={busy} onChange={e=>setDraft(e.target.value)} className="w-full rounded-xl border border-gray-300 bg-transparent p-3 text-sm dark:border-zinc-700"/>
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy||!draft.trim()} className="min-h-[44px] rounded-xl bg-indigo-600 px-4 text-sm font-semibold text-white disabled:opacity-50">Encrypt and send test message</button>
        <button type="button" disabled={busy} onClick={()=>void act("retry")} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Retry encrypted message</button>
        <button type="button" disabled={busy} onClick={()=>void act("history")} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Retrieve and decrypt history</button>
      </div>
    </form>
  </section>
}
