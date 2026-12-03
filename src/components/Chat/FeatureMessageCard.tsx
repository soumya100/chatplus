"use client"

import { FC, useEffect, useRef, useState } from "react"
import { createFeatureFeedRegistry, EMPTY_FEATURE_SNAPSHOT, type FeatureSnapshot } from "@/lib/feature-feed"
import axios from "axios"
import { pusherClient } from "@/lib/pusher"
import { toPusherKey } from "@/lib/utils"
import { CalendarDays, Check, Clock3, Loader2, Megaphone, Vote } from "lucide-react"

type Props = { sessionId: string; groupId: string; communityId?: string; featureType: "poll" | "event" | "announcement"; featureId: string }
const feeds = createFeatureFeedRegistry()
const channelListeners = new Map<string, { count: number; release: () => void }>()

function bindFeatureChannel(key: string, groupId: string, event: string) {
  const subscriptionKey = JSON.stringify([key, groupId, event])
  let entry = channelListeners.get(subscriptionKey)
  if (!entry) {
    const channel = pusherClient.subscribe(toPusherKey(`private-chat:group--${groupId}`))
    const refresh = () => { void feeds.refresh(key) }
    channel.bind(event, refresh)
    entry = { count: 0, release: () => channel.unbind(event, refresh) }
    channelListeners.set(subscriptionKey, entry)
  }
  entry.count++
  return () => {
    const current = channelListeners.get(subscriptionKey)
    if (current && --current.count === 0) {
      current.release()
      channelListeners.delete(subscriptionKey)
    }
  }
}

const FeatureMessageCard: FC<Props> = ({ sessionId, groupId, communityId, featureType, featureId }) => {
  const [snapshot, setSnapshot] = useState<{ key: string; value: FeatureSnapshot } | null>(null)
  const inFlight = useRef(false)
  const [busy, setBusy] = useState(false)
  const [selected, setSelected] = useState<string[] | null>(null)
  const [actionError, setActionError] = useState("")

  const endpoint = communityId ? `/api/community/${encodeURIComponent(communityId)}/features` : `/api/group/${encodeURIComponent(groupId)}/features`
  const key = JSON.stringify([sessionId, endpoint])
  const feed = snapshot?.key === key ? snapshot.value : EMPTY_FEATURE_SNAPSHOT
  const features = feed.data
  const error = feed.error || actionError
  useEffect(() => {
    if (!sessionId) return
    const unsubscribe = feeds.subscribe(key, async signal => {
      const response = await axios.get(endpoint, { signal })
      return response.data.features
    }, value => setSnapshot({ key, value }))
    let release = () => {}
    try {
      release = bindFeatureChannel(key, groupId, communityId ? "community_feature_updated" : "group_feature_updated")
    } catch {
      // The shared polling fallback remains active without Pusher.
    }
    return () => { release(); unsubscribe() }
  }, [key, endpoint, sessionId, groupId, communityId])
  useEffect(() => { setSelected(null); setActionError("") }, [key, featureId])

  const item = featureType === "poll"
    ? features?.polls.find(value => value.id === featureId)
    : featureType === "event"
      ? features?.events.find(value => value.id === featureId)
      : features?.announcements.find(value => value.id === featureId)

  const act = async (payload: Record<string, unknown>) => {
    if (busy || inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setActionError("")
    try {
      await axios.post(endpoint, payload)
      setSelected(null)
      await feeds.refresh(key, true)
    } catch (e: any) {
      setActionError(e?.response?.data?.message || "Unable to update this activity.")
    } finally { inFlight.current = false; setBusy(false) }
  }

  if (featureType === "announcement") {
    return <div className="mt-2 min-w-[min(18rem,70vw)] rounded-xl border border-amber-300/70 bg-amber-50/95 p-3 text-amber-950 shadow-sm dark:border-amber-300/20 dark:bg-amber-950/35 dark:text-amber-100">
      <div className="mb-1.5 flex items-center gap-2 text-[11px] font-bold uppercase tracking-wider"><Megaphone size={14}/> Group announcement</div>
      <p className="whitespace-pre-wrap break-words text-sm">{item?.text || "This announcement is no longer available."}</p>
      {item?.createdAt && <p className="mt-2 text-[10px] opacity-70">{new Date(item.createdAt).toLocaleString()}</p>}
    </div>
  }

  if (!features && error) return <div role="status" className="mt-2 rounded-lg bg-black/10 px-3 py-2 text-xs"><p>{error}</p><button type="button" className="mt-2 underline" onClick={() => void feeds.refresh(key)}>Retry</button></div>
  if (!features) return <div className="mt-2 flex items-center gap-2 rounded-xl border border-white/10 bg-black/10 px-3 py-2 text-xs opacity-75"><Loader2 size={13} className="animate-spin"/> Loading activity…</div>
  if (!item) return <p className="mt-2 rounded-lg bg-black/10 px-3 py-2 text-xs opacity-70">{error || "This activity is no longer available."}</p>

  if (featureType === "poll") {
    const poll = item
    const myVotes: string[] = selected ?? poll.myOptionIds ?? []
    const total = poll.options.reduce((sum: number, option: any) => sum + (option.votes?.length || 0), 0)
    return <div data-feature-id={featureId} className="mt-2 w-[min(20rem,72vw)] rounded-xl border border-indigo-200/40 bg-slate-950/10 p-3 shadow-sm dark:border-indigo-300/15 dark:bg-slate-950/25">
      <div className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider opacity-80"><Vote size={14}/> {communityId ? "Community poll" : "Group poll"}</div>
      <p className="mb-3 text-sm font-semibold">{poll.question}</p>
      <div className="space-y-2">{poll.options.map((option: any) => {
        const count = option.votes?.length || 0
        const percent = total ? Math.round(count / total * 100) : 0
        const chosen = myVotes.includes(option.id)
        return <button type="button" key={option.id} aria-pressed={chosen} disabled={busy || poll.closed} onClick={() => {
          if (poll.multiple) setSelected(current => { const choices = current ?? poll.myOptionIds ?? []; return choices.includes(option.id) ? choices.filter((id: string) => id !== option.id) : [...choices, option.id] })
          else void act({ action: "votePoll", pollId: poll.id, optionIds: [option.id] })
        }} className={`relative w-full overflow-hidden rounded-lg border px-3 py-2 text-left text-xs transition ${chosen ? "border-indigo-300 bg-indigo-500/15" : "border-white/15 bg-white/5 hover:bg-white/10"}`}>
          <span className="absolute inset-y-0 left-0 bg-indigo-400/15" style={{ width: `${percent}%` }}/>
          <span className="relative flex items-center justify-between gap-2"><span>{option.label}</span><span className="shrink-0 opacity-70">{count} · {percent}%</span></span>
        </button>
      })}</div>
      {poll.multiple && <button type="button" disabled={busy || poll.closed || !myVotes.length} onClick={() => void act({ action: "votePoll", pollId: poll.id, optionIds: myVotes })} className="mt-2 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40">{busy ? "Saving…" : "Submit vote"}</button>}
      <p className="mt-2 text-[10px] opacity-65">{total} votes{poll.closed ? " · Closed" : " · Tap an option to vote"}</p>
      {error && <p className="mt-1 text-[10px] text-rose-300">{error}</p>}
    </div>
  }

  const event = item
  const response = event.myResponse
  return <div data-feature-id={featureId} className="mt-2 w-[min(20rem,72vw)] rounded-xl border border-sky-200/40 bg-slate-950/10 p-3 shadow-sm dark:border-sky-300/15 dark:bg-slate-950/25">
    <div className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider opacity-80"><CalendarDays size={14}/> {communityId ? "Community event" : "Group event"}</div>
    <p className="text-sm font-semibold">{event.title}</p>
    <p className="mt-1 flex items-center gap-1.5 text-xs opacity-75"><Clock3 size={12}/>{new Date(event.startsAt).toLocaleString()}</p>
    {event.description && <p className="mt-2 whitespace-pre-wrap text-xs opacity-80">{event.description}</p>}
    {event.timeOptions?.length > 0 && <div className="mt-3 space-y-1.5">
      <p className="text-[11px] font-semibold opacity-80">Vote for a time</p>
      {event.timeOptions.map((option: any) => {
        const chosen = (selected ?? event.myOptionIds ?? []).includes(option.id)
        return <label key={option.id} className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-white/15 bg-white/5 px-2.5 py-2 text-xs">
          <span className="flex items-center gap-2"><input type="checkbox" checked={chosen} disabled={busy} onChange={e => setSelected(current => e.target.checked ? [...(current ?? event.myOptionIds ?? []), option.id] : (current ?? event.myOptionIds ?? []).filter((id: string) => id !== option.id))}/>{new Date(option.startsAt).toLocaleString()}</span>
          <span className="opacity-65">{option.votes?.length || 0} votes</span>
        </label>
      })}
      <button type="button" disabled={busy || !(selected ?? event.myOptionIds ?? []).length} onClick={() => void act({ action: "voteEvent", eventId: event.id, optionIds: selected ?? event.myOptionIds ?? [] })} className="rounded-lg bg-sky-600 px-3 py-1.5 text-[11px] font-semibold text-white disabled:opacity-40">{busy ? "Saving…" : "Submit time vote"}</button>
    </div>}
    <div className="mt-3 flex flex-wrap gap-1.5">{(["going", "maybe", "not-going"] as const).map(value => <button type="button" key={value} aria-pressed={response === value} disabled={busy} onClick={() => void act({ action: "respondEvent", eventId: event.id, response: value })} className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium capitalize transition ${response === value ? "border-sky-300 bg-sky-500/20" : "border-white/15 bg-white/5 hover:bg-white/10"}`}>{value.replace("-", " ")}</button>)}</div>
    <p className="mt-2 text-[10px] opacity-65">{event.responses?.going?.length || 0} going · {event.responses?.maybe?.length || 0} maybe</p>
    {error && <p className="mt-1 text-[10px] text-rose-300">{error}</p>}
  </div>
}

export default FeatureMessageCard
