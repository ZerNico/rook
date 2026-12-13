export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) {
    return '–'
  }
  const s = Math.floor(ms / 1000)
  if (s < 1) {
    return '<1s'
  }
  if (s < 60) {
    return `${s}s`
  }
  const m = Math.floor(s / 60)
  if (m < 60) {
    return `${m}m ${String(s % 60).padStart(2, '0')}s`
  }
  const h = Math.floor(m / 60)
  return `${h}h ${String(m % 60).padStart(2, '0')}m`
}

export function relativeTime(iso: string, now: number): string {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) {
    return ''
  }
  const diff = Math.max(0, now - t)
  const s = Math.floor(diff / 1000)
  if (s < 45) {
    return 'just now'
  }
  const m = Math.floor(s / 60)
  if (m < 60) {
    return `${Math.max(m, 1)}m ago`
  }
  const h = Math.floor(m / 60)
  if (h < 24) {
    return `${h}h ago`
  }
  const d = Math.floor(h / 24)
  if (d < 30) {
    return `${d}d ago`
  }
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export function fullTime(iso: string): string {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? iso : new Date(t).toLocaleString()
}

export const shortSha = (sha: string) => sha.slice(0, 7)

export function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

export function formatCount(n: number | null | undefined): string {
  if (n === null || n === undefined) {
    return 'unknown'
  }
  return n.toLocaleString()
}
