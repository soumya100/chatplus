"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { ShieldCheck, Smartphone, Loader2, RefreshCw } from "lucide-react"
import { QRCodeSVG } from "qrcode.react"
import { useSession } from "next-auth/react"
import { sasSessionIdentity } from "@/lib/e2ee/sas-contract"
import ExperimentalSasDialog from "./ExperimentalSasDialog"
import { enrollCurrentBrowser, inspectBrowserIdentity, saveIdentityComparison, forgetIdentityComparison, publishBrowserInitialKeys, replenishBrowserKeys, inspectPeerDevices, comparePeerDevice, preparePeerSessions, prepareOwnDeviceSessions, sendDeviceProbe, receiveDeviceProbes, shareExperimentalRoomKey, sendExperimentalMessage, readExperimentalMessages, experimentalConsent, challengeExperimentalSession, inspectExperimentalSessionReadiness, type TestMessageView, type PeerDevice } from "@/lib/e2ee/browser-enrollment"
import {fetchChatEncryptionStatus} from "@/lib/e2ee/chat-status-contract"
import type { ConsentStatus } from "@/lib/e2ee/consent-contract"
import type { ComparisonStatus } from "@/lib/e2ee/identity-comparison"
import type { EnrollmentPublicIdentity } from "@/lib/e2ee/enrollment-contract"

type RegisteredDevice = { deviceId: string; name: string; createdAt: number; revokedAt: number | null; trust: "unverified" }

export default function EncryptionDeviceSettings() {
  const {data:session,status}=useSession()
  const user=session?.user
  const identity=status==="authenticated"&&user?sasSessionIdentity(user.id,user.authVersion,user.authenticatedAt,user.mfaPending??false):null
  if(!identity)return <p className="text-sm text-slate-500" role="status">Sign in to manage experimental encryption devices.</p>
  return <SessionEncryptionDeviceSettings key={identity} sessionIdentity={identity}/>
}

function SessionEncryptionDeviceSettings({sessionIdentity}:{sessionIdentity:string}) {
  const [enabled, setEnabled] = useState(false)
  const [enrollmentEnabled, setEnrollmentEnabled] = useState(false)
  const [testRoomsEnabled, setTestRoomsEnabled] = useState(false)
  const [distributionEnabled, setDistributionEnabled] = useState(false)
  const [deviceEventsEnabled, setDeviceEventsEnabled] = useState(false)
  const [experimentalMessagesEnabled,setExperimentalMessagesEnabled]=useState(false)
  const [consentEnabled,setConsentEnabled]=useState(false)
  const [sasEnabled,setSasEnabled]=useState(false)
  const [sasDevice,setSasDevice]=useState("")
  const [consent,setConsent]=useState<ConsentStatus|null>(null)
  const [consentConfirmed,setConsentConfirmed]=useState(false)
  const [pilotConfirmed,setPilotConfirmed]=useState(false)
  const [testText,setTestText]=useState("")
  const [testMessages,setTestMessages]=useState<TestMessageView[]>([])
  const [keyInventory, setKeyInventory] = useState("")
  const [friends, setFriends] = useState<{ id: string; name: string }[]>([])
  const [peer, setPeer] = useState("")
  const [activeDirect,setActiveDirect]=useState<{peer:string;activationId:string}|null>(null)
  const activeDirectId=activeDirect?.peer===peer?activeDirect.activationId:undefined
  const [peerDevices, setPeerDevices] = useState<PeerDevice[]>([])
  const [peerDevice, setPeerDevice] = useState("")
  const [remoteCode, setRemoteCode] = useState("")
  const [remoteConfirmed, setRemoteConfirmed] = useState(false)
  const [accountId, setAccountId] = useState("")
  const [name, setName] = useState("")
  const [localIdentity, setLocalIdentity] = useState<EnrollmentPublicIdentity | null>(null)
  const [identityCode, setIdentityCode] = useState("")
  const [comparisons, setComparisons] = useState<Record<string, ComparisonStatus>>({})
  const [comparing, setComparing] = useState<RegisteredDevice | null>(null)
  const [peerCode, setPeerCode] = useState("")
  const [confirmed, setConfirmed] = useState(false)
  const [forgetting, setForgetting] = useState<RegisteredDevice | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [devices, setDevices] = useState<RegisteredDevice[]>([])
  const [pending, setPending] = useState<RegisteredDevice | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const load = useCallback(async () => {
    const response = await fetch("/api/e2ee/devices", { cache: "no-store" })
    const data = await response.json()
    if (!response.ok) throw new Error(data.message || "Unable to load encryption devices.")
    if(data.enabled===true&&sasSessionIdentity(data.accountId,data.authVersion,data.authenticatedAt)!==sessionIdentity)throw new Error("Encryption session changed. Sign in again.")
    setEnabled(data.enabled === true)
    setEnrollmentEnabled(data.enrollmentEnabled === true)
    setTestRoomsEnabled(data.testRoomsEnabled === true)
    setDistributionEnabled(data.keyDistributionEnabled === true)
    setDeviceEventsEnabled(data.deviceEventsEnabled === true)
    setExperimentalMessagesEnabled(data.experimentalMessagesEnabled === true)
    setConsentEnabled(data.consentEnabled === true)
    setSasEnabled(data.sasEnabled === true)
    setSasDevice("")
    setConsent(null)
    setConsentConfirmed(false)
    setTestText("")
    setTestMessages([])
    setPeerDevices([])
    setPeerDevice("")
    setRemoteCode("")
    setRemoteConfirmed(false)
    const nextAccount = data.enabled === true && typeof data.accountId === "string" ? data.accountId : ""
    setAccountId(nextAccount)
    setLocalIdentity(null)
    setIdentityCode("")
    setComparisons({})
    setDevices(Array.isArray(data.devices) ? data.devices : [])
    setLoaded(true)
    if (nextAccount) {
      try {
        const snapshot = await inspectBrowserIdentity(nextAccount)
        setLocalIdentity(snapshot.localIdentity)
        setIdentityCode(snapshot.code)
        setComparisons(snapshot.comparisons)
        if (snapshot.localIdentity && data.keyDistributionEnabled === true) {
          const response = await fetch("/api/friends/list", { cache: "no-store" })
          if (!response.ok) throw new Error("Unable to load friends for peer comparison.")
          const list = await response.json()
          setFriends(Array.isArray(list) ? list.filter(item => typeof item?.id === "string" && typeof item?.name === "string").map(item => ({ id: item.id, name: item.name })) : [])
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Local identity inspection failed.")
      }
    }
  }, [sessionIdentity])
  useEffect(() => {
    void load().catch(() => { setError("Unable to load encryption devices."); setLoaded(true) })
  }, [load])

  const [maintainingKeys, setMaintainingKeys] = useState(false)
  const maintenanceInFlight = useRef(false)
  const lastMaintenance = useRef({ device: "", started: 0 })
  useEffect(() => {
    if (!distributionEnabled || !accountId || !localIdentity || busy) return
    let active = true
    const sync = async () => {
      if (maintenanceInFlight.current || document.visibilityState !== "visible") return
      // Ending a foreground operation must not immediately reacquire the
      // device lock ahead of the next user action (especially opening SAS).
      const device = JSON.stringify([accountId, localIdentity.deviceId])
      const started = Date.now()
      if (lastMaintenance.current.device === device && started - lastMaintenance.current.started < 120000) return
      lastMaintenance.current = { device, started }
      maintenanceInFlight.current = true
      setMaintainingKeys(true)
      try {
        const result = await replenishBrowserKeys(accountId)
        if (active) setKeyInventory(result)
      } catch {
        if (active) setKeyInventory("Key maintenance paused. Sign in again or refresh to retry.")
      } finally {
        maintenanceInFlight.current = false
        setMaintainingKeys(false)
      }
    }
    void sync()
    const timer = window.setInterval(() => void sync(), 120000)
    return () => { active = false; window.clearInterval(timer) }
  }, [distributionEnabled, accountId, localIdentity, busy])

  async function enroll() {
    if (busy || !accountId || !name.trim()) return
    setBusy(true)
    setError("")
    setMessage("")
    setLocalIdentity(null)
    try {
      await enrollCurrentBrowser(accountId, name)
      await load()
      setMessage("Browser registered. Device remains unverified.")
      setName("")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to enroll browser.")
    } finally { setBusy(false) }
  }

  async function prepareOwnSessions(recover=false){
    if(busy||!accountId||!localIdentity)return
    setBusy(true)
    setError("")
    setMessage("")
    try{setMessage(await prepareOwnDeviceSessions(accountId,recover))}
    catch(cause){setError(cause instanceof Error?cause.message:"Own-device session preparation failed.")}
    finally{setBusy(false)}
  }

  async function peerOperation(action: "query" | "compare" | "prepare" | "recover-sessions") {
    if (busy || !accountId || !localIdentity || !peer) return
    if (action === "compare" && (!peerDevice || !remoteConfirmed || !remoteCode.trim())) return
    setBusy(true)
    setError("")
    setMessage("")
    try {
      if (action === "compare") {
        await comparePeerDevice(accountId, peer, peerDevice, remoteCode)
        setRemoteCode("")
        setRemoteConfirmed(false)
        setPeerDevice("")
        setMessage("Peer public keys compared on this browser.")
      }
      if (action === "prepare"||action==="recover-sessions") setMessage(await preparePeerSessions(accountId, peer,action==="recover-sessions"))
      setPeerDevices(await inspectPeerDevices(accountId, peer))
    } catch (cause) {
      setPeerDevices([])
      setError(cause instanceof Error ? cause.message : "Peer operation failed.")
    } finally { setBusy(false) }
  }

  async function consentAction(action:"status"|"initialize-friendship"|"propose"|"accept"|"cancel"|"attest"|"approve-preparation"|"commit-staging-pilot"|"commit-production-direct",directPreparation=false){
    if(!consentEnabled||busy||!accountId||!localIdentity||!peer)return
    if(action!=="status"&&!consent)return
    if((action==="propose"||action==="accept"||action==="approve-preparation")&&!consentConfirmed)return
    if(action==="approve-preparation"&&(consent?.state!=="agreed"||!consent.activationPreparation?.eligible))return
    if((action==="commit-staging-pilot"||action==="commit-production-direct")&&(!pilotConfirmed||consent?.state!=="agreed"||!consent.pilotCutover?.eligible||!consent.directPreparationId))return
    if((action==="accept"||action==="cancel")&&(!consent||consent.state==="none"))return
    setBusy(true)
    setError("")
    setMessage("")
    try{
      const next=await experimentalConsent(accountId,peer,action,consent&&consent.state!=="none"?consent.offerId:undefined,consent?.generation,consent?.state==="agreed"?consent.activationPreparation?.revision:undefined,directPreparation,consent?.state==="agreed"?consent.directPreparationId:undefined)
      setConsent(next)
      setConsentConfirmed(false)
      setPilotConfirmed(false)
      if(action==="initialize-friendship"){
        setMessage("Direct setup is available. Both people must still agree. This chat is not encrypted.")
        return
      }
      if(action==="commit-production-direct"&&next.state==="agreed"){
        setMessage(next.pilotCutover?.committed?"Encrypted text activated. Open the direct chat on this device.":"Approval saved for up to two minutes. Your contact must also approve.")
        return
      }
      setMessage(action==="commit-staging-pilot"&&next.state==="agreed"?(next.pilotCutover?.committed?"Staging pilot reserved permanently. Open the conversation to use its synthetic ciphertext composer.":"Irreversible staging approval recorded. Waiting for the other participant."):action==="approve-preparation"&&next.state==="agreed"?(next.activationPreparation?.bothApproved?"Both participants approved the preparation snapshot. Encryption is still inactive.":"Preparation approval recorded for two minutes. Encryption is still inactive."):next.state==="agreed"?"Mutual consent recorded. Conversation encryption is not active.":action==="propose"?"Consent proposal recorded. Waiting for the other participant.":action==="cancel"?"Experimental consent withdrawn.":"Consent status refreshed.")
    }catch(cause){
      setConsent(null)
      setConsentConfirmed(false)
      setError(cause instanceof Error?cause.message:"Consent operation failed.")
    }finally{setBusy(false)}
  }

  async function testMessageAction(action:"send"|"retry"|"history"){
    if(!experimentalMessagesEnabled||busy||!accountId||!peer||!localIdentity)return
    if(action==="send"&&!testText.trim())return
    setBusy(true)
    setError("")
    setMessage("")
    try{
      if(action==="history")setTestMessages(await readExperimentalMessages(accountId,peer))
      else{
        const draft=action==="send"?testText:undefined
        setMessage(await sendExperimentalMessage(accountId,peer,draft))
        if(action==="send")setTestText("")
      }
    }catch{
      setError("Experimental message operation failed. Check the compared devices, room-key exchange and pending encrypted retry.")
    }finally{setBusy(false)}
  }

  async function checkActiveDirect(){
    if(busy||!accountId||!peer)return
    setBusy(true);setError("");setMessage("");setActiveDirect(null)
    try{
      const status=await fetchChatEncryptionStatus([accountId,peer].sort().join("--"))
      if(status.mode==="reserved"&&status.directPilot){
        setActiveDirect({peer,activationId:status.directPilot.activationId})
        setMessage("Direct pilot is reserved. Use its separate key exchange controls.")
      }else setMessage("No active direct pilot is available for this conversation.")
    }catch{setError("Unable to verify direct pilot status.")}
    finally{setBusy(false)}
  }
  async function exchangeTestRoomKey(recoverInterrupted=false,directPreparation=false,directActivationId?:string) {
    if (!deviceEventsEnabled || busy || !accountId || !peer) return
    setBusy(true)
    setError("")
    setMessage("")
    try { setMessage(await shareExperimentalRoomKey(accountId,peer,recoverInterrupted,directPreparation,directActivationId)) }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Test room-key exchange failed.") }
    finally { setBusy(false) }
  }

  async function sessionReadiness(deviceId?:string,sibling=false,directPreparation=false){
    if(!deviceEventsEnabled||busy||!accountId||!peer)return
    setBusy(true)
    setError("")
    setMessage("")
    try{setMessage(await (deviceId?challengeExperimentalSession(accountId,peer,deviceId,sibling,directPreparation):inspectExperimentalSessionReadiness(accountId,peer,directPreparation)))}
    catch(cause){setError(cause instanceof Error?cause.message:"Experimental session readiness check failed.")}
    finally{setBusy(false)}
  }

  async function deviceDiagnostic(deviceId: string, action: "send" | "receive" | "recover",ownAccount=false,scoped=false,directPreparation=false,directActivationId?:string) {
    const target=ownAccount?accountId:peer
    if (!deviceEventsEnabled || busy || !accountId || !target) return
    setBusy(true)
    setError("")
    setMessage("")
    try {
      setMessage(await (action === "send" ? sendDeviceProbe(accountId, target, deviceId) : receiveDeviceProbes(accountId, target, deviceId, action==="recover",scoped?peer:undefined,directPreparation,directActivationId)))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Encrypted diagnostic failed.")
    } finally { setBusy(false) }
  }

  async function publishKeys() {
    if (!accountId || !localIdentity || busy) return
    setBusy(true)
    setError("")
    setMessage("")
    try { setMessage(await publishBrowserInitialKeys(accountId)) }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Public key publication failed.") }
    finally { setBusy(false) }
  }

  async function compare() {
    if (!comparing || !accountId || !confirmed || busy) return
    setBusy(true)
    setError("")
    setMessage("")
    try {
      await saveIdentityComparison(accountId, comparing.deviceId, peerCode)
      setComparing(null)
      setPeerCode("")
      setConfirmed(false)
      await load()
      setMessage("Public keys matched and saved on this browser. Messaging encryption remains inactive.")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Identity comparison failed.")
    } finally { setBusy(false) }
  }

  async function forget() {
    if (!forgetting || !accountId || busy) return
    setBusy(true)
    setError("")
    setMessage("")
    try {
      await forgetIdentityComparison(accountId, forgetting.deviceId)
      setForgetting(null)
      await load()
      setMessage("Local comparison removed.")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to remove comparison.")
    } finally { setBusy(false) }
  }

  async function revoke() {
    if (!pending || busy) return
    setBusy(true)
    setError("")
    setMessage("")
    try {
      const response = await fetch("/api/e2ee/devices", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "revoke", deviceId: pending.deviceId }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.message || "Unable to revoke device.")
      setPending(null)
      setMessage("Device registration revoked.")
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to revoke device.")
    } finally { setBusy(false) }
  }

  // Do not advertise an experimental feature in ordinary production settings.
  if (!enabled && !error) return null
  const active = devices.filter(device => device.revokedAt === null)
  const revoked = devices.filter(device => device.revokedAt !== null)
  return (
    <section aria-labelledby="encryption-devices-heading" className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="rounded-xl bg-indigo-500/10 p-2.5 text-indigo-600 dark:text-indigo-300"><ShieldCheck size={22} aria-hidden="true"/></span>
          <div><h2 id="encryption-devices-heading" className="font-semibold text-slate-900 dark:text-white">Encryption devices</h2>
            <p className="mt-1 text-sm text-slate-500 dark:text-zinc-400">Device registration alone does not encrypt chats. Check each conversation for its status.</p></div>
        </div>
        <button type="button" disabled={busy || !loaded} onClick={() => { setError(""); void load().catch(() => setError("Unable to refresh devices.")) }} className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-slate-200 px-3 text-xs font-semibold dark:border-zinc-700 disabled:opacity-50"><RefreshCw size={15} aria-hidden="true"/>Refresh</button>
      </div>
      {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
      {message && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-300">{message}</p>}
      {enabled && <>
        {enrollmentEnabled ? <>
        <p className="text-xs text-slate-500 dark:text-zinc-400">Register this browser only on a device you control. Public-key registration does not establish peer trust. Sign in again if your session is older than 10 minutes.</p>
        <form className="space-y-2 rounded-xl border border-slate-200 p-3 dark:border-zinc-700" onSubmit={event => { event.preventDefault(); void enroll() }}>
          <label htmlFor="encryption-device-name" className="block text-sm font-medium">Register this browser</label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input id="encryption-device-name" required maxLength={64} value={name} disabled={busy} onChange={event => setName(event.target.value)} placeholder="e.g. Personal phone" className="min-w-0 flex-1 rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm dark:border-zinc-700 dark:bg-zinc-950"/>
            <button type="submit" disabled={busy || !accountId || !name.trim()} className="min-h-[44px] rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{busy ? "Working…" : "Register browser"}</button>
          </div>
          <p className="text-xs text-slate-500 dark:text-zinc-400">Clearing browser data can permanently lose these keys. Keep this browser available to read encrypted messages.</p>
        </form>
        </> : <p role="status" className="text-sm">New registrations are paused. You can still manage existing devices.</p>}
        {localIdentity && <div className="space-y-2 rounded-xl border border-slate-200 p-3 dark:border-zinc-700">
          <p className="text-sm font-medium">Initial public keys</p>
          <p className="text-xs text-slate-500 dark:text-zinc-400">Publish the signed device and one-time public keys for this browser. Initial publication is explicit. When experimental key distribution is enabled, this visible settings page checks and replenishes available keys. Message encryption remains inactive.</p>
          <button type="button" disabled={busy} onClick={() => void publishKeys()} className="min-h-[44px] rounded-xl border border-indigo-200 px-3 text-xs font-semibold text-indigo-700 disabled:opacity-50 dark:border-indigo-900 dark:text-indigo-300">Publish initial keys</button>
          {distributionEnabled && keyInventory && <p role="status" className="text-xs text-slate-600 dark:text-zinc-300">{keyInventory}</p>}
        </div>}
        {localIdentity && <details className="space-y-3 rounded-xl border border-slate-200 p-3 dark:border-zinc-700">
          <summary className="cursor-pointer text-sm font-medium">This browser&apos;s public identity</summary>
          <p className="text-xs text-slate-500 dark:text-zinc-400">Compare this code directly on another device you control, or transfer it using a separate trusted channel. This QR is not a verified device-linking or trust protocol. It contains public identity keys only.</p>
          <div className="w-fit rounded-xl bg-white p-3"><QRCodeSVG value={identityCode} size={176} level="M" title="Public encryption device identity, not a trust verification code"/></div>
          <button type="button" disabled={busy || !identityCode} onClick={() => void navigator.clipboard.writeText(identityCode).then(() => setMessage("Public identity code copied.")).catch(() => setError("Clipboard unavailable. Select and copy the identity code below."))} className="min-h-[44px] rounded-xl border border-slate-200 px-3 text-xs font-semibold dark:border-zinc-700">Copy identity code</button>
          <textarea aria-label="Public identity code" readOnly value={identityCode} rows={3} className="w-full break-all rounded-lg border border-slate-200 bg-transparent p-2 font-mono text-xs dark:border-zinc-700"/>
          <p className="break-all font-mono text-xs">Ed25519: {localIdentity.ed25519}</p>
          <p className="break-all font-mono text-xs">Curve25519: {localIdentity.curve25519}</p>
        </details>}
        {distributionEnabled && localIdentity && <section aria-label="Experimental peer key preparation" className="space-y-3 rounded-xl border border-slate-200 p-3 dark:border-zinc-700">
          <p className="text-sm font-semibold">Peer device comparison</p>
          <p className="text-xs text-slate-500 dark:text-zinc-400">Compare public keys directly with your friend through an independent trusted channel. No chat messages are sent. When device events are enabled, compared devices can exchange fixed diagnostics and isolated test-room keys after session preparation.</p>
          <label htmlFor="e2ee-peer" className="block text-sm font-medium">Friend</label>
          <select id="e2ee-peer" value={peer} disabled={busy} onChange={event => { setPeer(event.target.value); setActiveDirect(null); setConsent(null); setConsentConfirmed(false); setPilotConfirmed(false); setTestText(""); setTestMessages([]); setPeerDevices([]); setPeerDevice(""); setRemoteCode(""); setRemoteConfirmed(false) }} className="w-full rounded-xl border border-slate-300 bg-transparent px-3 py-2 text-sm dark:border-zinc-700">
            <option value="">Select friend</option>
            {friends.map(friend => <option key={friend.id} value={friend.id}>{friend.name}</option>)}
          </select>
          <button type="button" disabled={busy || !peer} onClick={() => void peerOperation("query")} className="min-h-[44px] rounded-xl border px-3 text-sm font-medium disabled:opacity-50">Retrieve signed devices</button>
          <ul className="space-y-2">{peerDevices.map(device => <li key={device.deviceId} className="rounded-xl border p-3">
            <p className="break-all font-mono text-xs">{device.deviceId}</p>
            <p className="text-xs">{device.comparison === "matched" ? "Keys compared on this browser" : device.comparison === "changed" ? "Key change detected — do not trust" : "Unverified"}</p>
            {sasEnabled&&device.comparison!=="changed"&&device.comparison!=="revoked"&&<button type="button" disabled={busy || maintainingKeys} onClick={()=>{
              if (maintenanceInFlight.current) return
              setBusy(true)
              setSasDevice(device.deviceId)
            }} className="min-h-[44px] rounded-lg border px-3 text-xs font-semibold disabled:opacity-50">Interactive device verification</button>}
            {deviceEventsEnabled && device.comparison === "matched" && <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" disabled={busy} onClick={() => void deviceDiagnostic(device.deviceId, "send")} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Send encrypted diagnostic</button>
              <button type="button" disabled={busy} onClick={() => void deviceDiagnostic(device.deviceId, "receive")} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Retrieve test events</button>
              {activeDirectId&&<><button type="button" disabled={busy} onClick={()=>void deviceDiagnostic(device.deviceId,"receive",false,false,false,activeDirectId)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Retrieve active direct keys</button><button type="button" disabled={busy} onClick={()=>void deviceDiagnostic(device.deviceId,"recover",false,false,false,activeDirectId)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Recover interrupted active key</button></>}
              {consent?.state==="agreed"&&consent.directPreparationId&&<><button type="button" disabled={busy} onClick={()=>void deviceDiagnostic(device.deviceId,"receive",false,false,true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Retrieve direct preparation keys</button><button type="button" disabled={busy} onClick={()=>void deviceDiagnostic(device.deviceId,"recover",false,false,true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Recover interrupted direct key</button></>}
              <button type="button" disabled={busy} onClick={()=>void deviceDiagnostic(device.deviceId,"recover")} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Discard interrupted test event</button>
              <p className="basis-full text-xs text-slate-500 dark:text-zinc-400">Recovery discards only an interrupted test event without acknowledging it. Exchange a fresh test key afterward.</p>
              <button type="button" disabled={busy||!experimentalMessagesEnabled} onClick={()=>void sessionReadiness(device.deviceId)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Challenge test session</button>
              {consent?.state==="agreed"&&consent.directPreparationId&&<button type="button" disabled={busy} onClick={()=>void sessionReadiness(device.deviceId,false,true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Challenge direct preparation session</button>}
            </div>}
            {device.comparison === "uncompared" && <button type="button" disabled={busy} onClick={() => { setPeerDevice(device.deviceId); setRemoteCode(""); setRemoteConfirmed(false) }} className="min-h-[44px] text-sm font-semibold text-indigo-600 dark:text-indigo-300">Compare peer identity</button>}
          </li>)}</ul>
          {sasEnabled&&sasDevice&&<ExperimentalSasDialog key={JSON.stringify([accountId,peer,sasDevice])} accountId={accountId} peer={peer} deviceId={sasDevice} onClose={()=>{setSasDevice("");setBusy(false)}}/>}
          {peerDevice && <form onSubmit={event => { event.preventDefault(); void peerOperation("compare") }} className="space-y-2">
            <label htmlFor="remote-code" className="block text-sm">Public identity code from that device</label>
            <textarea id="remote-code" required maxLength={512} rows={3} value={remoteCode} disabled={busy} onChange={event => { setRemoteCode(event.target.value); setRemoteConfirmed(false) }} className="w-full rounded-xl border bg-transparent p-2 font-mono text-xs"/>
            <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={remoteConfirmed} disabled={busy} onChange={event => setRemoteConfirmed(event.target.checked)}/>I obtained the code independently from my friend.</label>
            <button type="submit" disabled={busy || !remoteConfirmed || !remoteCode.trim()} className="min-h-[44px] rounded-xl bg-indigo-600 px-3 text-sm font-semibold text-white disabled:opacity-50">Compare and save peer keys</button>
          </form>}
          <button type="button" disabled={busy || !peerDevices.length || peerDevices.some(device => device.comparison !== "matched")} onClick={() => void peerOperation("prepare")} className="min-h-[44px] rounded-xl border border-indigo-200 px-3 text-sm font-semibold text-indigo-700 disabled:opacity-50 dark:border-indigo-900 dark:text-indigo-300">Prepare peer sessions</button>
          <button type="button" disabled={busy||!peerDevices.length||peerDevices.some(d=>d.comparison!=="matched")} onClick={()=>void peerOperation("recover-sessions")} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Recover interrupted peer sessions</button>
          {deviceEventsEnabled && <button type="button" disabled={busy || !peerDevices.length || peerDevices.some(device => device.comparison !== "matched")} onClick={() => void exchangeTestRoomKey()} className="min-h-[44px] rounded-xl border border-indigo-200 px-3 text-sm font-semibold text-indigo-700 disabled:opacity-50 dark:border-indigo-900 dark:text-indigo-300">Rotate and exchange test room key</button>}
          {deviceEventsEnabled&&peer&&<div className="space-y-2 rounded-xl border p-3 dark:border-zinc-700">
            <p className="text-sm font-semibold">Reserved direct pilot key recovery</p>
            <button type="button" disabled={busy} onClick={()=>void checkActiveDirect()} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Check direct pilot status</button>
            {activeDirectId&&<><p className="text-xs text-slate-500">Compare all current devices and prepare Olm sessions before rotating. Recipients must retrieve the new key. Existing pending ciphertext is preserved.</p><button type="button" disabled={busy||!peerDevices.length||peerDevices.some(d=>d.comparison!=="matched")} onClick={()=>void exchangeTestRoomKey(false,false,activeDirectId)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Rotate active direct room key</button><button type="button" disabled={busy||!peerDevices.length||peerDevices.some(d=>d.comparison!=="matched")} onClick={()=>void exchangeTestRoomKey(true,false,activeDirectId)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Recover active direct key exchange</button></>}
          </div>}
          {deviceEventsEnabled && <div className="space-y-1"><button type="button" disabled={busy || !peerDevices.length || peerDevices.some(device => device.comparison !== "matched")} onClick={() => void exchangeTestRoomKey(true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Recover interrupted test key exchange</button><p className="text-xs text-slate-500 dark:text-zinc-400">Abandons an unfinished test key exchange and rotates a fresh session. Pending encrypted messages are preserved; already delivered keys cannot be recalled.</p></div>}
          {deviceEventsEnabled && <p className="text-xs text-slate-500 dark:text-zinc-400">Test room only. Queue acceptance is not confirmation that a recipient imported the key. Existing chat messages remain unencrypted.</p>}
          {experimentalMessagesEnabled&&peer&&<div className="space-y-2 rounded-xl border p-3 dark:border-zinc-700"><p className="text-sm font-semibold">Experimental session readiness</p><p className="text-xs text-slate-500 dark:text-zinc-400">After exchanging a test room key, challenge each compared recipient device. The recipient retrieves test events to decrypt and return a response; retrieve test events here to check it. Confirmation is local, per device and expires within 10 minutes. It does not activate chat encryption.</p><button type="button" disabled={busy} onClick={()=>void sessionReadiness()} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Check session confirmations</button></div>}
          {consentEnabled && peer && <section aria-label="Experimental conversation consent" className="space-y-3 rounded-xl border border-slate-200 p-3 dark:border-zinc-700">
            <p className="text-sm font-semibold">Conversation encryption consent</p>
            <p className="text-xs text-slate-500 dark:text-zinc-400">Preparation only. Mutual consent does not activate encryption or change existing chats. Approval expires after 24 hours or when friendship, account sessions or registered device identities change.</p>
            <p role="status" className="text-sm font-medium">{!consent?"Check consent status":consent.plaintextBlocked?"Conversation reserved — activation unavailable":consent.state==="none"?"No active proposal":consent.state==="agreed"?"Both participants agreed — activation unavailable":consent.proposedByMe?"Waiting for peer approval":"Peer has proposed encryption"}</p>
            {consent && consent.state!=="none" && <p className="text-xs text-slate-500">Expires {new Date(consent.expiresAt).toLocaleString()}</p>}
            {consent && <div className="space-y-2 rounded-lg border border-slate-200 p-3 dark:border-zinc-700" aria-label="Encryption preparation checks">
              <p className="text-xs font-semibold">Server preparation checks</p>
              {([
                ["Mutual consent current",consent.readiness.mutualConsent],
                ["Signed readiness from every device",consent.state==="agreed" && consent.directPreparationId
                  ? consent.directSessionReadiness === true
                  : consent.readiness.signedSessionReadiness],
                ["Published keys for all agreed devices",consent.readiness.publishedDeviceKeys],
                ["No legacy history in either chat ID",consent.readiness.legacyHistoryEmpty],
                ["No pending legacy delivery",consent.readiness.legacyOutboxEmpty],
                ["No tracked unexpired legacy upload token",consent.readiness.legacyUploadWindowClear],
              ] as const).map(([label,passed])=><div key={label} className="flex justify-between gap-2 text-xs">
                <span>{label}</span><span className={passed?"font-medium text-emerald-700 dark:text-emerald-300":"font-medium text-amber-700 dark:text-amber-300"}>{passed?"Pass":"Pending"}</span>
              </div>)}
              <p className="text-xs text-slate-500 dark:text-zinc-400">Checks are a snapshot, not permission to activate encryption. Published keys do not prove session readiness or key receipt. The upload window excludes pre-upgrade tokens and does not prove in-flight uploads have drained. Real chat activation is unavailable.</p>
            </div>}
            <button type="button" disabled={busy} onClick={()=>void consentAction("status")} className="min-h-[44px] rounded-xl border px-3 text-sm font-medium disabled:opacity-50">Refresh consent status</button>
            {consent && !consent.plaintextBlocked && !consent.generation &&
              <div className="space-y-2 text-xs">
                <p role="note">This older chat needs a one-time update before direct setup. Your messages stay unchanged and unencrypted. This step gives no consent on either person’s behalf.</p>
                {consent.state==="none"?
                  <button type="button" disabled={busy} onClick={()=>void consentAction("initialize-friendship")} className="min-h-[44px] rounded-xl border px-3 font-semibold disabled:opacity-50">Prepare existing friendship</button>:
                  <p>Withdraw the current test proposal or wait for it to expire first.</p>}
              </div>}
            {consent && !consent.plaintextBlocked && ((consent.state==="none" && consent.generation) || (consent.state==="offered" && !consent.proposedByMe)) && <>
              <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={consentConfirmed} disabled={busy} onChange={event=>setConsentConfirmed(event.target.checked)}/>I agree to prepare encrypted messaging with the compared devices. I understand this does not activate encryption.</label>
              <button type="button" disabled={busy||!consentConfirmed||!peerDevices.length||peerDevices.some(d=>d.comparison!=="matched")} onClick={()=>void consentAction(consent.state==="none"?"propose":"accept")} className="min-h-[44px] rounded-xl bg-indigo-600 px-3 text-sm font-semibold text-white disabled:opacity-50">{consent.state==="none"?"Propose encryption":"Accept proposal"}</button>
            </>}
            {consent?.state==="agreed"&&!consent.plaintextBlocked&&consent.directPreparationId&&<div className="space-y-2 rounded-xl border p-3 dark:border-zinc-700">
              <p className="text-sm font-semibold">Separate direct-room preparation</p>
                <ol aria-label="Direct chat setup steps" className="list-decimal space-y-1 pl-5 text-xs">
                  <li>Compare every device’s public identity code over a separate trusted channel. The symbol check alone does not mark a device as compared.</li>
                  <li>Both people must prepare peer sessions and exchange direct preparation keys.</li>
                  <li>On each device, retrieve the other person’s direct preparation keys.</li>
                  <li>Challenge each verified device. Both people must retrieve again to process challenges and once more to receive responses.</li>
                  <li>Check direct preparation confirmations and submit signed readiness on each device. Refresh consent status after both people submit.</li>
                </ol>
              <p className="text-xs text-slate-500">Prepare native room keys independently of the synthetic test room. All current devices must be compared. These keys do not enable live messaging.</p>
              <button type="button" disabled={busy} onClick={()=>void exchangeTestRoomKey(false,true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Exchange direct preparation keys</button>
              <button type="button" disabled={busy} onClick={()=>void exchangeTestRoomKey(true,true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Recover direct preparation key exchange</button>
              <p className="text-xs">Direct-room signed readiness: {consent.directSessionReadiness?"Complete at last refresh":"Incomplete"}. Finish all room key exchanges before challenging every peer and sibling device.</p>
              <button type="button" disabled={busy} onClick={()=>void sessionReadiness(undefined,false,true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Check direct preparation confirmations</button>
              <button type="button" disabled={busy} onClick={()=>void consentAction("attest",true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Submit signed direct-room readiness</button>
            </div>}
            {consent?.state==="agreed"&&!consent.plaintextBlocked&&consent.activationPreparation&&<div className="space-y-2 rounded-xl border p-3 dark:border-zinc-700">
              <p className="text-sm font-semibold">Activation preparation rehearsal</p>
              <p className="text-xs text-slate-500">Both participants must approve the same current readiness snapshot within two minutes. New evidence, rotation or observed legacy blockers invalidate approvals. This does not change the conversation mode.</p>
              <p className="text-xs">{consent.activationPreparation.eligible?"Server checks passed at last refresh.":"Server checks are incomplete."} Your approval: {consent.activationPreparation.approvedByMe?"recorded":"pending"} · Peer approval: {consent.activationPreparation.approvedByPeer?"recorded":"pending"}</p>
              <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={consentConfirmed} disabled={busy||!consent.activationPreparation.eligible} onChange={event=>setConsentConfirmed(event.target.checked)}/>I approve this preparation snapshot only, not activation.</label>
              <button type="button" disabled={busy||!consentConfirmed||!consent.activationPreparation.eligible||consent.activationPreparation.approvedByMe} onClick={()=>void consentAction("approve-preparation")} className="min-h-[44px] rounded-xl border px-3 text-sm font-medium disabled:opacity-50">Approve preparation snapshot</button>
              {consent.pilotCutover&&<div className="space-y-2 rounded-xl border border-amber-300 p-3">
                <p className="text-sm font-semibold">{consent.pilotCutover.production?"Turn on end-to-end encrypted text permanently":"Irreversible staging-only cutover"}</p>
                <p className="text-xs text-slate-500">{consent.pilotCutover.production?"Both people must approve. This empty conversation will permanently reject ordinary messages and attachments. Text expires after at most 30 days. The limit is 2,048 messages. Losing browser keys or revoking a device can make earlier messages unreadable for either person.":"Disposable QA accounts only. Both participants must explicitly approve this exact snapshot. Plaintext and legacy history will be permanently blocked for this pair. Pilot storage is limited to 30 days and 2,048 messages; no live user data. Older pilot records retain their original expiry."}</p>
                <p className="text-xs">Your cutover approval: {consent.pilotCutover.approvedByMe?"recorded":"pending"} · Peer: {consent.pilotCutover.approvedByPeer?"recorded":"pending"}</p>
                <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={pilotConfirmed} disabled={busy||!consent.pilotCutover.eligible} onChange={event=>setPilotConfirmed(event.target.checked)}/>{consent.pilotCutover.production?"I understand that this change cannot be undone. Require encrypted text for this chat.":"I explicitly approve permanently blocking plaintext for this disposable staging conversation."}</label>
                <button type="button" disabled={busy||!pilotConfirmed||!consent.pilotCutover.eligible||consent.pilotCutover.approvedByMe} onClick={()=>void consentAction(consent.pilotCutover?.production?"commit-production-direct":"commit-staging-pilot")} className="min-h-[44px] rounded-xl border border-amber-500 px-3 text-sm font-semibold disabled:opacity-50">{consent.pilotCutover.production?"Approve permanent encryption":"Approve irreversible staging cutover"}</button>
              </div>}
            </div>}
            {consent?.state==="agreed"&&!consent.plaintextBlocked&&<div className="space-y-1"><button type="button" disabled={busy} onClick={()=>void consentAction("attest")} className="min-h-[44px] rounded-xl border px-3 text-sm font-medium disabled:opacity-50">Submit signed session readiness</button><p className="text-xs text-slate-500">After mutual consent, finish all test key exchanges on both accounts first. Then challenge every peer and sibling device and submit from each registered device. Any rotation or recovery resets readiness for both accounts. This is preparation only.</p></div>}
            {consent && consent.state!=="none" && <button type="button" disabled={busy} onClick={()=>void consentAction("cancel")} className="min-h-[44px] rounded-xl border px-3 text-sm font-medium disabled:opacity-50">Withdraw consent</button>}
          </section>}
          {testRoomsEnabled && experimentalMessagesEnabled && peer && <section aria-label="Experimental encrypted test conversation" className="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50/40 p-3 dark:border-indigo-900 dark:bg-indigo-950/20">
            <p className="text-sm font-semibold">Encrypted test conversation</p>
            <p className="text-xs text-slate-600 dark:text-zinc-400">Use synthetic test text only. Exchange a test room key first; the recipient must retrieve test events before decrypting. This is not production chat encryption.</p>
            <div aria-label="Test message history" className="max-h-72 space-y-2 overflow-auto rounded-lg border border-slate-200 p-2 dark:border-zinc-700">
              {!testMessages.length && <p className="p-2 text-xs text-slate-500">No test messages loaded.</p>}
              {testMessages.map(item=><div key={item.id} className={item.outgoing?"ml-auto max-w-[85%] rounded-xl bg-indigo-600 p-2 text-white":"mr-auto max-w-[85%] rounded-xl bg-white p-2 dark:bg-zinc-800"}>
                <p className="text-xs font-medium">{item.outgoing?"You":"Peer"} · {item.status==="decrypted"?"Decrypted locally":"Unavailable"}</p>
                <p className="whitespace-pre-wrap break-words text-sm">{item.body??"Encrypted message unavailable: missing key or unverified identity."}</p>
              </div>)}
            </div>
            <form onSubmit={event=>{event.preventDefault();void testMessageAction("send")}} className="space-y-2">
              <label htmlFor="e2ee-test-text" className="block text-sm">Synthetic test message</label>
              <textarea id="e2ee-test-text" autoComplete="off" maxLength={500} rows={3} required value={testText} disabled={busy} onChange={event=>setTestText(event.target.value)} className="w-full rounded-xl border bg-white p-2 text-sm dark:bg-zinc-900"/>
              <div className="flex flex-wrap gap-2">
                <button type="submit" disabled={busy||!testText.trim()||!peerDevices.length||peerDevices.some(d=>d.comparison!=="matched")} className="min-h-[44px] rounded-xl bg-indigo-600 px-3 text-sm font-semibold text-white disabled:opacity-50">Encrypt and send test message</button>
                <button type="button" disabled={busy} onClick={()=>void testMessageAction("retry")} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Retry encrypted message</button>
                <button type="button" disabled={busy} onClick={()=>void testMessageAction("history")} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Retrieve and decrypt history</button>
              </div>
            </form>
          </section>}
          <p className="text-xs text-slate-500 dark:text-zinc-400">Experimental. Unexpected key changes block preparation; no automatic trust reset. Claimed prekeys cannot be reused.</p>
        </section>}
        <p className="text-sm font-medium text-slate-800 dark:text-zinc-200">{active.length} of 10 active registrations</p>
        {!active.length && <p className="rounded-xl border border-dashed border-slate-200 p-4 text-sm text-slate-500 dark:border-zinc-700">No active encryption device registrations.</p>}
        {distributionEnabled&&localIdentity&&<div className="space-y-1 rounded-xl border p-3 dark:border-zinc-700"><button type="button" disabled={busy||active.some(d=>d.deviceId!==localIdentity.deviceId&&comparisons[d.deviceId]!=="matched")} onClick={()=>void prepareOwnSessions()} className="min-h-[44px] rounded-xl border px-3 text-sm font-semibold disabled:opacity-50">Prepare my other device sessions</button><button type="button" disabled={busy||active.some(d=>d.deviceId!==localIdentity.deviceId&&comparisons[d.deviceId]!=="matched")} onClick={()=>void prepareOwnSessions(true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Recover interrupted own-device sessions</button><p className="text-xs text-slate-500 dark:text-zinc-400">Compare each device independently and publish its keys first. This prepares Olm sessions only; it does not synchronize chat history or activate encryption.</p></div>}
        <ul className="space-y-2">
          {active.map(device => <li key={device.deviceId} className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 p-3 dark:border-zinc-700">
            <Smartphone size={21} className="shrink-0 text-slate-400" aria-hidden="true"/>
            <div className="min-w-0 flex-1">
              <p className="break-words text-sm font-semibold text-slate-900 dark:text-white">{device.name}</p>
              <p className="break-all text-xs text-slate-500 dark:text-zinc-400">{device.deviceId} · Registered {new Date(device.createdAt).toLocaleDateString()}</p>
              <p className={comparisons[device.deviceId] === "changed" ? "mt-1 text-xs font-semibold text-rose-700 dark:text-rose-300" : comparisons[device.deviceId] === "matched" ? "mt-1 text-xs text-emerald-700 dark:text-emerald-300" : "mt-1 text-xs text-amber-700 dark:text-amber-300"}>{localIdentity?.deviceId === device.deviceId ? "This browser · registered" : comparisons[device.deviceId] === "changed" ? "Key change detected — do not trust" : comparisons[device.deviceId] === "matched" ? "Keys compared on this browser" : "Unverified"}</p>
            </div>
            {localIdentity && localIdentity.deviceId !== device.deviceId && <div className="flex flex-wrap gap-2">
              {comparisons[device.deviceId] === "matched" || comparisons[device.deviceId] === "changed" ?
                <button type="button" disabled={busy || !!pending || !!comparing || !!forgetting} onClick={() => setForgetting(device)} className="min-h-[44px] rounded-xl border border-slate-200 px-3 text-xs font-semibold dark:border-zinc-700">Remove comparison</button> :
                <button type="button" disabled={busy || !!pending || !!comparing || !!forgetting} onClick={() => { setComparing(device); setPeerCode(""); setConfirmed(false) }} className="min-h-[44px] rounded-xl border border-indigo-200 px-3 text-xs font-semibold text-indigo-700 dark:border-indigo-900 dark:text-indigo-300">Compare identity</button>}
            </div>}
            {deviceEventsEnabled&&localIdentity&&localIdentity.deviceId!==device.deviceId&&comparisons[device.deviceId]==="matched"&&<div className="basis-full flex flex-wrap gap-2">
              <button type="button" disabled={busy} onClick={()=>void deviceDiagnostic(device.deviceId,"send",true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Send own-device diagnostic</button>
              <button type="button" disabled={busy} onClick={()=>void deviceDiagnostic(device.deviceId,"receive",true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Retrieve own-device diagnostics</button>
              {peer&&activeDirectId&&<><button type="button" disabled={busy} onClick={()=>void deviceDiagnostic(device.deviceId,"receive",true,true,false,activeDirectId)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Retrieve sibling active direct keys</button><button type="button" disabled={busy} onClick={()=>void deviceDiagnostic(device.deviceId,"recover",true,true,false,activeDirectId)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Recover interrupted sibling active key</button></>}
              {peer&&experimentalMessagesEnabled&&<><button type="button" disabled={busy} onClick={()=>void deviceDiagnostic(device.deviceId,"receive",true,true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Retrieve conversation keys and confirmations</button>{consent?.state==="agreed"&&consent.directPreparationId&&<><button type="button" disabled={busy} onClick={()=>void deviceDiagnostic(device.deviceId,"receive",true,true,true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Retrieve sibling direct preparation keys</button><button type="button" disabled={busy} onClick={()=>void deviceDiagnostic(device.deviceId,"recover",true,true,true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Recover interrupted sibling direct key</button></>}<button type="button" disabled={busy} onClick={()=>void sessionReadiness(device.deviceId,true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Challenge sibling test session</button>{consent?.state==="agreed"&&consent.directPreparationId&&<button type="button" disabled={busy} onClick={()=>void sessionReadiness(device.deviceId,true,true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Challenge sibling direct preparation</button>}<button type="button" disabled={busy} onClick={()=>void deviceDiagnostic(device.deviceId,"recover",true,true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Discard interrupted conversation key</button></>}
              <button type="button" disabled={busy} onClick={()=>void deviceDiagnostic(device.deviceId,"recover",true)} className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold disabled:opacity-50">Discard interrupted diagnostic</button>
            </div>}
            <button type="button" aria-label={"Revoke encryption device " + device.name} disabled={busy || !!pending || !!comparing || !!forgetting} onClick={() => setPending(device)} className="min-h-[44px] rounded-xl border border-rose-200 px-3 text-xs font-semibold text-rose-700 disabled:opacity-50 dark:border-rose-900 dark:text-rose-300">Revoke</button>
          </li>)}
        </ul>
        {comparing && <form aria-label="Compare public device identity" onSubmit={event => { event.preventDefault(); void compare() }} className="space-y-3 rounded-xl border border-indigo-200 p-4 dark:border-indigo-900">
          <p className="text-sm font-semibold">Compare {comparing.name}</p>
          <p className="text-xs text-slate-500 dark:text-zinc-400">Open Security &amp; Login on that device. Copy its own public identity code directly from that browser. Do not use a code supplied by the directory or received through an unverified ChatPlus message.</p>
          <label htmlFor="peer-identity-code" className="block text-sm font-medium">Other device identity code</label>
          <textarea id="peer-identity-code" required rows={4} maxLength={512} value={peerCode} onChange={event => { setPeerCode(event.target.value); setConfirmed(false) }} disabled={busy} className="w-full rounded-xl border border-slate-300 bg-transparent p-3 font-mono text-xs dark:border-zinc-700"/>
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)}/><span>I obtained this code independently from the other device.</span></label>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy} onClick={() => { setComparing(null); setPeerCode(""); setConfirmed(false) }} className="min-h-[44px] rounded-xl border border-slate-200 px-4 text-sm dark:border-zinc-700">Cancel</button>
            <button type="submit" disabled={busy || !confirmed || !peerCode.trim()} className="min-h-[44px] rounded-xl bg-indigo-600 px-4 text-sm font-semibold text-white disabled:opacity-50">Compare and save</button>
          </div>
        </form>}
        {forgetting && <div role="group" aria-label="Remove local identity comparison" className="space-y-3 rounded-xl border border-amber-200 p-4 dark:border-amber-900">
          <p className="text-sm">Remove the previously compared keys for <strong>{forgetting.name}</strong>? A new independent comparison will be required. Unexpected key changes may indicate impersonation.</p>
          <div className="flex gap-2"><button type="button" disabled={busy} onClick={() => setForgetting(null)} className="min-h-[44px] rounded-xl border px-3 text-sm">Cancel</button><button type="button" disabled={busy} onClick={() => void forget()} className="min-h-[44px] rounded-xl bg-amber-700 px-3 text-sm text-white">Remove saved keys</button></div>
        </div>}
        {pending && <div role="group" aria-label="Confirm encryption device revocation" className="space-y-3 rounded-xl border border-rose-200 p-4 dark:border-rose-900">
          <p className="text-sm">Revoke <strong>{pending.name}</strong>? Revoking removes this device’s registration. It does not erase keys or copies already on the device.</p>
          <p role="alert" className="text-sm font-medium text-amber-800 dark:text-amber-200">You and your contacts may lose access to earlier messages sent from this device, even after you reload the chat. You cannot undo revocation.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy} onClick={() => setPending(null)} className="min-h-[44px] rounded-xl border border-slate-200 px-4 text-sm dark:border-zinc-700">Cancel</button>
            <button type="button" disabled={busy} onClick={() => void revoke()} className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-rose-700 px-4 text-sm font-medium text-white disabled:opacity-50">{busy && <Loader2 size={15} className="animate-spin" aria-hidden="true"/>}Confirm revocation</button>
          </div>
        </div>}
        {!!revoked.length && <details className="rounded-xl border border-slate-200 p-3 dark:border-zinc-700"><summary className="cursor-pointer text-sm font-medium">Revoked registrations ({revoked.length})</summary><ul className="mt-3 space-y-2">{revoked.map(device => <li key={device.deviceId} className="break-all text-xs text-slate-500 dark:text-zinc-400">{device.name} · {device.deviceId} · Revoked {new Date(device.revokedAt!).toLocaleDateString()}</li>)}</ul></details>}
      </>}
    </section>
  )
}
