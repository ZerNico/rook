import { useSyncExternalStore } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import type { EventFrame } from '@rook/api'
import { loadApiClient, loadedApiClient } from './api'
import { keys } from './queries'

/**
 * One EventSource per browser tab, opened from the authenticated shell. Events only say what
 * changed; state is always refetched from the authoritative snapshot, so a missed or
 * duplicated event can never leave the UI wrong for long.
 */
export type StreamState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'offline'

export type StreamMessage = EventFrame

/** Collects bursts of events and applies them once, so a busy run can't thrash the UI. */
export function createInvalidator(qc: QueryClient, delayMs = 150) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let reset = false
  let snapshot = false
  const reviews = new Set<string>()

  const flush = () => {
    timer = undefined
    if (reset) {
      reset = snapshot = false
      reviews.clear()
      void qc.invalidateQueries()
      return
    }
    if (snapshot || reviews.size) {
      void qc.invalidateQueries({ queryKey: keys.snapshot })
      // Avoid replaying an entire paged archive on each tool call. A deep
      // browsing session keeps its cursor; returning refetches stale pages.
      void qc.invalidateQueries({ queryKey: ['repository-reviews'], refetchType: 'none' })
    }
    if (snapshot) {
      // A bare snapshot event is how instance changes (settings, providers) reach other tabs.
      void qc.invalidateQueries({ queryKey: keys.settings })
      void qc.invalidateQueries({ queryKey: keys.repositoryDefaults })
      void qc.invalidateQueries({ queryKey: keys.status })
      // Answers and learnings change without a review event.
      void qc.invalidateQueries({ queryKey: keys.learningsAll })
      void qc.invalidateQueries({ queryKey: keys.threadRepliesAll })
    }
    for (const id of reviews) {
      void qc.invalidateQueries({ queryKey: keys.review(id) })
      void qc.invalidateQueries({ queryKey: keys.publication(id) })
    }
    snapshot = false
    reviews.clear()
  }

  return {
    push(msg: StreamMessage) {
      if (msg.type === 'reset') {
        reset = true
      } else if (msg.type === 'snapshot') {
        snapshot = true
      } else {
        reviews.add(msg.id)
      }
      timer ??= setTimeout(flush, delayMs)
    },
    flushNow() {
      if (timer) {
        clearTimeout(timer)
      }
      flush()
    },
    dispose() {
      if (timer) {
        clearTimeout(timer)
      }
      timer = undefined
    },
  }
}

// ---- singleton connection + external store -------------------------------------------------

let state: StreamState = 'idle'
const listeners = new Set<() => void>()

function setState(next: StreamState) {
  if (state === next) {
    return
  }
  state = next
  for (const l of listeners) {
    l()
  }
}

export const getStreamState = () => state
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

export function useStreamState(): StreamState {
  return useSyncExternalStore(subscribe, getStreamState, getStreamState)
}

/** The browser's EventSource handles the initial connection. Poll only during outages. */
export function useFallbackPolling() {
  const stream = useStreamState()
  return stream !== 'open' && stream !== 'connecting'
}

export interface StreamHandle {
  close(): void
}

export function openEventStream(
  qc: QueryClient,
  cursor: number,
  onAuthLost?: () => void,
): StreamHandle {
  if (typeof EventSource === 'undefined') {
    setState('offline')
    return { close: () => setState('idle') }
  }

  type Client = NonNullable<ReturnType<typeof loadedApiClient>>
  const inv = createInvalidator(qc)
  let es: EventSource | undefined
  let lastId = cursor
  let wasDown = false
  let closed = false
  let retry: ReturnType<typeof setTimeout> | undefined
  let attempt = 0

  const start = (client: Client) => {
    const connect = () => {
      if (closed) {
        return
      }
      setState(wasDown ? 'reconnecting' : 'connecting')
      es = new EventSource(`${client.eventsPath}?after=${lastId}`)
      es.onopen = () => {
        attempt = 0
        setState('open')
        // Converge after any gap: the durable log replays, and one refetch settles the rest.
        if (wasDown) {
          inv.push({ type: 'snapshot' })
        }
        wasDown = false
      }
      es.onmessage = (ev: MessageEvent<string>) => {
        const msg = client.decodeEventFrame(ev.data)
        if (!msg) {
          return
        }
        const id = Number(ev.lastEventId)
        if (Number.isFinite(id) && ev.lastEventId !== '') {
          // Duplicates and replays of applied events are ignored; a reset is always honoured.
          if (id <= lastId && msg.type !== 'reset') {
            return
          }
          lastId = id
        }
        inv.push(msg)
      }
      es.onerror = () => {
        wasDown = true
        if (es && es.readyState === EventSource.CLOSED) {
          // The browser gave up (for example after a 401). Verify the session, then retry slowly.
          es.close()
          setState('reconnecting')
          onAuthLost?.()
          const delay = Math.min(15_000, 1000 * 2 ** attempt++)
          retry = setTimeout(connect, delay)
        } else {
          setState('reconnecting')
        }
      }
    }
    connect()
  }

  // The shell only opens the stream after its first request, so the client is normally loaded.
  const ready = loadedApiClient()
  if (ready) {
    start(ready)
  } else {
    setState('connecting')
    loadApiClient().then(
      (client) => {
        if (!closed) {
          start(client)
        }
      },
      () => {
        if (!closed) {
          setState('offline')
        }
      },
    )
  }

  return {
    close() {
      closed = true
      if (retry) {
        clearTimeout(retry)
      }
      es?.close()
      inv.dispose()
      setState('idle')
    },
  }
}
