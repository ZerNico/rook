/**
 * In-process wake-up signal for SSE streams. SQLite's event log is
 * authoritative; streams re-read it after each notification, so a missed or
 * coalesced wake-up never loses events.
 */
export class Hub {
  private waiters = new Set<() => void>()
  private readonly closing = new AbortController()

  /** Aborted on shutdown so long-lived streams end promptly. */
  get closed(): AbortSignal {
    return this.closing.signal
  }

  shutdown(): void {
    this.closing.abort()
    this.notify()
  }

  /** Call only after the transaction that wrote events has committed. */
  notify(): void {
    const waiters = this.waiters
    this.waiters = new Set()
    for (const wake of waiters) {
      wake()
    }
  }

  /** Resolve on the next notify, timeout or abort. */
  wait(timeoutMs: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted || this.closing.signal.aborted) {
        resolve()
        return
      }
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        this.waiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, timeoutMs)
      signal.addEventListener('abort', done, { once: true })
      this.waiters.add(done)
    })
  }

  get size(): number {
    return this.waiters.size
  }
}
