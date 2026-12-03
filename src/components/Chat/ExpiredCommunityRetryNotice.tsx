"use client"

import { useState } from "react"
import { discardExpiredCommunityRequest, type PendingRequest } from "@/lib/community-pending-request"

export default function ExpiredCommunityRetryNotice({ pending, onDismiss }: { pending: PendingRequest; onDismiss: () => void }) {
  const [reviewed, setReviewed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  return <section role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-400/30 dark:bg-amber-950/30 dark:text-amber-100">
    <p className="font-semibold">Expired pending request</p>
    <p className="mt-1 text-xs">The previous attempt may already have succeeded. Review the community history before discarding its retry identifier. Discarding does not publish anything.</p>
    <label className="mt-3 flex items-start gap-2 text-xs"><input type="checkbox" checked={reviewed} onChange={event => setReviewed(event.target.checked)} disabled={busy}/> I have reviewed the history and want to discard this expired retry.</label>
    <div className="mt-3 flex flex-wrap gap-2">
      <button type="button" disabled={!reviewed || busy} onClick={async () => {
        setBusy(true)
        try { await discardExpiredCommunityRequest(pending); onDismiss() }
        catch { setError("Unable to discard the expired retry. Try again.") }
        finally { setBusy(false) }
      }} className="rounded-lg bg-amber-800 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">Discard expired retry</button>
      <button type="button" disabled={busy} onClick={onDismiss} className="rounded-lg border border-amber-400 px-3 py-2 text-xs font-semibold">Keep retry record</button>
    </div>
    {error && <p role="status" className="mt-2 text-xs">{error}</p>}
  </section>
}
