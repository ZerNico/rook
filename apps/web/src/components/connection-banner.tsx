import { Loader2Icon, WifiOffIcon } from 'lucide-react'
import { useStreamState } from '../lib/events'

/** Shown only when live updates are down. A running review is never marked failed for this. */
export function ConnectionBanner() {
  const state = useStreamState()
  if (state === 'reconnecting') {
    return (
      <div
        role="status"
        className="flex items-start gap-2 border-b border-border bg-warning/10 px-4 py-1.5 text-[0.8rem] leading-snug text-foreground"
      >
        <Loader2Icon aria-hidden className="mt-0.5 size-3.5 shrink-0 animate-spin text-warning" />
        Reconnecting to Rook. Reviews keep running on the server, and this page refreshes every few
        seconds until the connection is back.
      </div>
    )
  }
  if (state === 'offline') {
    return (
      <div
        role="status"
        className="flex items-start gap-2 border-b border-border bg-muted px-4 py-1.5 text-[0.8rem] leading-snug"
      >
        <WifiOffIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        This browser can’t receive live updates, so the page refreshes every few seconds.
      </div>
    )
  }
  return null
}

export function StreamDot({ className }: { className?: string }) {
  const state = useStreamState()
  const label =
    state === 'open'
      ? 'Live'
      : state === 'connecting'
        ? 'Connecting'
        : state === 'idle'
          ? 'Idle'
          : 'Reconnecting'
  const color =
    state === 'open'
      ? 'bg-success'
      : state === 'connecting' || state === 'idle'
        ? 'bg-muted-foreground/50'
        : 'bg-warning animate-rook-pulse'
  return (
    <span className={className} title={`Live updates: ${label}`}>
      <span aria-hidden className={`block size-1.5 rounded-full ${color}`} />
      <span className="sr-only">Live updates: {label}</span>
    </span>
  )
}
