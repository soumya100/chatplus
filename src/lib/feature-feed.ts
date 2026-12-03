// One live feed per authenticated account and resource, regardless of how
// many activity cards are mounted. Entries exist only while observed.
export type FeatureData = { polls: any[]; events: any[]; announcements: any[] }
export type FeatureSnapshot = { data: FeatureData | null; error: string }
export const EMPTY_FEATURE_SNAPSHOT: FeatureSnapshot = { data: null, error: "" }

type FetchFeed = (signal: AbortSignal) => Promise<FeatureData>
type Listener = (snapshot: FeatureSnapshot) => void
type Entry = {
  snapshot: FeatureSnapshot
  listeners: Set<Listener>
  fetch: FetchFeed
  controller?: AbortController
  pending?: Promise<void>
  timer?: ReturnType<typeof setInterval>
}

export function createFeatureFeedRegistry(intervalMs = 30000) {
  const entries = new Map<string, Entry>()
  function refresh(key: string, force = false): Promise<void> {
    const entry = entries.get(key)
    if (!entry) return Promise.resolve()
    if (entry.pending && !force) return entry.pending
    entry.controller?.abort()
    const controller = new AbortController()
    entry.controller = controller
    const current = () => entries.get(key) === entry && entry.controller === controller && !controller.signal.aborted
    const publish = (snapshot: FeatureSnapshot) => {
      if (!current()) return
      entry.snapshot = snapshot
      entry.listeners.forEach(listener => listener(snapshot))
    }
    const pending = Promise.resolve().then(() => entry.fetch(controller.signal)).then(data => {
      publish({ data, error: "" })
    }).catch(() => {
      // Fail closed: never retain results after a permission or fetch failure.
      publish({ data: null, error: "Activity details are temporarily unavailable." })
    }).finally(() => {
      if (current()) entry.pending = undefined
    })
    entry.pending = pending
    return pending
  }
  function subscribe(key: string, fetch: FetchFeed, listener: Listener): () => void {
    let entry = entries.get(key)
    if (!entry) {
      entry = { snapshot: EMPTY_FEATURE_SNAPSHOT, listeners: new Set(), fetch }
      entries.set(key, entry)
      entry.timer = setInterval(() => {
        if (typeof document === "undefined" || document.visibilityState !== "hidden") void refresh(key)
      }, intervalMs)
    }
    entry.listeners.add(listener)
    listener(entry.snapshot)
    if (!entry.snapshot.data && !entry.pending) void refresh(key)
    const subscribed = entry
    return () => {
      subscribed.listeners.delete(listener)
      if (!subscribed.listeners.size && entries.get(key) === subscribed) {
        clearInterval(subscribed.timer)
        subscribed.controller?.abort()
        entries.delete(key)
      }
    }
  }
  return { subscribe, refresh }
}

// Shared by the message cards and activity management workspace.
export const featureFeeds = createFeatureFeedRegistry()
