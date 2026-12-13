import type { PullStatus } from '@rook/core'

// A per-tab paint cache, not a publication check. Never store titles, repository
// names, source or SHAs. Key by the opaque review id and connected App.
const prefix = 'rook:pull-badge:'
const maxAge = 5 * 60_000
export type PullBadge = Pick<PullStatus, 'state' | 'authorId' | 'mergeable'>

export function readBadge(key: string): PullBadge | undefined {
  try {
    const raw = sessionStorage.getItem(prefix + key)
    if (!raw) {
      return undefined
    }
    const data: unknown = JSON.parse(raw)
    if (!Array.isArray(data)) {
      return undefined
    }
    const values: ReadonlyArray<unknown> = data
    const [at, state, authorId, mergeable] = values
    const now = Date.now()
    if (typeof at !== 'number' || at > now || now - at > maxAge) {
      return undefined
    }
    if (state !== 'open' && state !== 'merged' && state !== 'draft' && state !== 'closed') {
      return undefined
    }
    return {
      state,
      ...(typeof authorId === 'number' && Number.isSafeInteger(authorId) && authorId > 0
        ? { authorId }
        : null),
      ...(typeof mergeable === 'boolean' ? { mergeable } : null),
    }
  } catch {
    return undefined
  }
}
export function saveBadge(key: string, { state, authorId, mergeable }: PullBadge) {
  try {
    sessionStorage.setItem(prefix + key, JSON.stringify([Date.now(), state, authorId, mergeable]))
  } catch {
    /* optional in private windows */
  }
}
export function clearBadges() {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i)
      if (key?.startsWith(prefix)) {
        sessionStorage.removeItem(key)
      }
    }
  } catch {
    /* unavailable */
  }
}
