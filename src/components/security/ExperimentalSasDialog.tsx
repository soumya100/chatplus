"use client"

import {useEffect,useRef,useState} from "react"
import {sasComparisonBinding} from "@/lib/e2ee/sas-contract"
import {openExperimentalSas,type SasController,type SasAction,type SasView} from "@/lib/e2ee/browser-enrollment"

export default function ExperimentalSasDialog({accountId,peer,deviceId,onClose}:{accountId:string;peer:string;deviceId:string;onClose:()=>void}){
  const controller=useRef<SasController|null>(null)
  const [view,setView]=useState<SasView|null>(null)
  const [busy,setBusy]=useState(true)
  const [error,setError]=useState("")
  const [comparedBinding,setComparedBinding]=useState<string|null>(null)
  const [now,setNow]=useState(Date.now())
  const actionInFlight=useRef(false)
  useEffect(()=>{
    let active=true
    const lifecycle=new AbortController()
    let local:SasController|null=null
    // Defer opening until the effect survives the synchronous Strict Mode
    // cleanup/remount cycle. An abandoned effect must not take the lock.
    void Promise.resolve().then(()=>active?openExperimentalSas(accountId,peer,deviceId,lifecycle.signal):null).then(async session=>{
      if(!session)return
      if(!active){session.close();return}
      local=session
      controller.current=session
      const next=await session.act("refresh")
      if(active)setView(next)
    }).catch(cause=>{if(active)setError(cause instanceof Error?cause.message:"Unable to open verification.")}).finally(()=>{if(active)setBusy(false)})
    const tick=window.setInterval(()=>setNow(Date.now()),1000)
    return ()=>{active=false;lifecycle.abort();window.clearInterval(tick);local?.close();if(controller.current===local)controller.current=null}
  },[accountId,peer,deviceId])
  async function act(action:SasAction){
    const session=controller.current
    if(busy||error||!session||actionInFlight.current)return
    const visibleBinding=sasComparisonBinding(view)
    if(action==="confirm"&&(!visibleBinding||comparedBinding!==visibleBinding))return
    if(action==="mismatch"&&!visibleBinding)return
    const actionExpiry=view?.expiresAt??0
    if(actionExpiry>0&&actionExpiry<=Date.now())return
    actionInFlight.current=true
    setBusy(true)
    setError("")
    try{
      const next=await session.act(action,action==="confirm"?comparedBinding??undefined:action==="mismatch"?visibleBinding??undefined:undefined)
      if(controller.current===session){setView(next);setComparedBinding(null)}
    }catch(cause){if(controller.current===session){setError(cause instanceof Error?cause.message:"Verification failed.");setView(null);setComparedBinding(null)}}
    finally{actionInFlight.current=false;if(controller.current===session)setBusy(false)}
  }
  const visibleBinding=sasComparisonBinding(view,now)
  const compared=visibleBinding!==null&&comparedBinding===visibleBinding
  const expiresAt=view?.expiresAt??0
  const expired=expiresAt>0&&expiresAt<=now
  const active=Boolean(view&&!expired&&!error&&!["done","cancelled"].includes(view.phase))
  useEffect(()=>{
    if(!expired||view?.phase==="done"||view?.phase==="cancelled")return
    const session=controller.current
    controller.current=null
    session?.close()
    setComparedBinding(null)
    setBusy(false)
  },[expired,view?.phase])
  const control="min-h-[44px] rounded-lg border px-3 py-2 text-sm font-semibold disabled:opacity-50"
  return <section aria-label="Experimental native device verification" className="space-y-3 rounded-xl border border-indigo-200 bg-white p-4 dark:border-indigo-900 dark:bg-zinc-900">
    <div className="flex flex-wrap items-start justify-between gap-2"><div><h3 className="text-sm font-semibold">Verify peer device (experimental)</h3><p className="break-all font-mono text-xs">{deviceId}</p></div><button type="button" className={control} onClick={()=>{controller.current?.close();controller.current=null;onClose()}}>Close verification</button></div>
    <p className="text-xs text-slate-500 dark:text-zinc-400">Use an independent trusted channel to compare the symbols on both devices. This tests native SDK verification only; it does not replace manual comparison or activate chat encryption. Leaving or reloading ends the local ceremony.</p>
    {error&&<p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
    {expired&&view?.phase!=="done"&&view?.phase!=="cancelled"&&<p role="alert" className="text-sm">Verification expired. Close and start a fresh session.</p>}
    {busy&&<p role="status" className="text-xs">Processing verification…</p>}
    {view&&<p role="status" className="text-sm font-medium">{({idle:"No active request",waiting:"Waiting for peer; refresh after their action", "accept-request":"Incoming verification request",start:"Both devices ready", "accept-sas":"Accept native SAS exchange",compare:"Compare the values independently",confirmed:"Waiting for the peer to confirm",done:"Native SDK verification completed",cancelled:"Verification cancelled"})[view.phase]}</p>}
    {active&&expiresAt>0&&<p className="text-xs">Expires in {Math.max(0,Math.ceil((expiresAt-now)/1000))} seconds</p>}
    {active&&view?.phase==="compare"&&<>
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">{view.emoji.map((item,index)=><div key={index} className="rounded-lg bg-slate-100 p-2 text-center dark:bg-zinc-800"><span className="block text-2xl">{item.symbol}</span><span className="text-xs">{item.description}</span></div>)}</div>
      <p className="text-sm font-mono">{view.decimals.join(" · ")}</p>
      <label className="flex gap-2 text-sm"><input type="checkbox" checked={compared} disabled={busy} onChange={e=>setComparedBinding(e.target.checked?visibleBinding:null)}/>I independently compared these values with the other person.</label>
      <div className="flex flex-wrap gap-2"><button type="button" className={control+" bg-indigo-600 text-white"} disabled={busy||!compared} onClick={()=>void act("confirm")}>Values match</button><button type="button" className={control+" text-rose-600"} disabled={busy} onClick={()=>void act("mismatch")}>Values do not match</button></div>
    </>}
    {active&&<div className="flex flex-wrap gap-2">
      {view?.phase==="idle"&&<button type="button" className={control} disabled={busy} onClick={()=>void act("request")}>Request verification</button>}
      {view?.phase==="accept-request"&&<button type="button" className={control} disabled={busy} onClick={()=>void act("accept-request")}>Accept request</button>}
      {view?.phase==="start"&&<button type="button" className={control} disabled={busy} onClick={()=>void act("start")}>Start SAS</button>}
      {view?.phase==="accept-sas"&&<button type="button" className={control} disabled={busy} onClick={()=>void act("accept-sas")}>Accept SAS exchange</button>}
      <button type="button" className={control} disabled={busy} onClick={()=>void act("refresh")}>Refresh verification</button>
      {view?.phase!=="idle"&&<button type="button" className={control} disabled={busy} onClick={()=>void act("cancel")}>Cancel verification</button>}
    </div>}
  </section>
}
