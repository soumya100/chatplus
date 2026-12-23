"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { chatLimit, packedUrl, restoreGzip } from "@/lib/attachment-compression"

async function restore(src: string, inline: boolean, signal: AbortSignal, limit: number) {
  const metadata = packedUrl(src, limit)
  if (!metadata) throw new Error("Invalid compressed URL")
  // Only inert browser media may be opened at a same-origin object URL.
  if (inline && !/^(?:image\/(?:png|jpeg|webp|gif)|(?:audio|video)\/[a-z0-9.+-]+)$/.test(metadata.type)) {
    throw new Error("Unsupported preview type")
  }
  const response = await fetch(src, { signal, redirect: "error", credentials: "omit" })
  if (!response.ok || !response.body) throw new Error("Download unavailable")
  const bytes = await restoreGzip(response.body, metadata.size, limit)
  return new Blob([bytes], { type: inline ? metadata.type : "application/octet-stream" })
}

type PreviewProps = { src: string; children: (src: string) => ReactNode }

export function MediaPreview({ src, children }: PreviewProps) {
  if (!src.includes("/cp-gzip-v1/")) return <>{children(src)}</>
  return <CompressedPreview key={src} src={src}>{children}</CompressedPreview>
}

function CompressedPreview({ src, children }: PreviewProps) {
  const holder = useRef<HTMLDivElement>(null)
  const [url, setUrl] = useState("")
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    let objectUrl = ""
    let observer: IntersectionObserver | undefined
    const load = async () => {
      observer?.disconnect()
      try {
        const blob = await restore(src, true, controller.signal, chatLimit)
        if (!controller.signal.aborted) {
          objectUrl = URL.createObjectURL(blob)
          setUrl(objectUrl)
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      }
    }
    if (holder.current && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) void load()
      }, { rootMargin: "160px" })
      observer.observe(holder.current)
    } else void load()
    return () => {
      controller.abort()
      observer?.disconnect()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [src, attempt])

  if (url) return <>{children(url)}</>
  if (failed) return <button type="button" onClick={() => { setFailed(false); setAttempt(n => n + 1) }}>Retry loading media</button>
  return <div ref={holder} role="status" className="text-xs">Loading media…</div>
}

type LinkProps = {
  src: string; name: string; className: string; children: ReactNode; open?: boolean; limit?: number
}

export function AttachmentLink({ src, name, className, children, open, limit = chatLimit }: LinkProps) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => { request.current?.abort() }, [src])

  if (!src.includes("/cp-gzip-v1/")) {
    return <a href={src} className={className} download={open ? undefined : name}
      target={open ? "_blank" : undefined} rel="noopener noreferrer">{children}</a>
  }
  async function download() {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setFailed(false)
    try {
      const blob = await restore(src, false, controller.signal, limit)
      if (controller.signal.aborted) return
      const link = document.createElement("a")
      link.href = URL.createObjectURL(blob)
      link.download = name
      try { link.click() } finally { setTimeout(() => URL.revokeObjectURL(link.href), 30000) }
    } catch {
      if (!controller.signal.aborted) setFailed(true)
    } finally {
      request.current = null
      setBusy(false)
    }
  }
  return <>
    <button type="button" disabled={busy} onClick={download} className={className}>{children}</button>
    {busy && <span role="status" className="text-xs">Preparing download…</span>}
    {failed && <span role="alert" className="text-xs">Download failed. Select the file to retry.</span>}
  </>
}
