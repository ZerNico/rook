import { verificationPending } from '@rook/core'
import type { Activity, Phase, Review, Severity } from '@rook/core'

export const ACTIVE_PHASES: ReadonlyArray<Phase> = [
  'queued',
  'preparing',
  'investigating',
  'verifying',
  'publishing',
]

export const isActive = (phase: Phase) => ACTIVE_PHASES.includes(phase)

export const PHASE_LABEL: Record<Phase, string> = {
  queued: 'Queued',
  preparing: 'Preparing',
  investigating: 'Investigating',
  verifying: 'Verifying',
  publishing: 'Publishing',
  completed: 'Completed',
  incomplete: 'Incomplete',
  failed: 'Failed',
  cancelled: 'Cancelled',
  superseded: 'Superseded',
}

/** Short status for a review row or header, honest about preview vs. published. */
export function statusLabel(
  review: Pick<Review, 'phase' | 'preview' | 'result' | 'error'>,
): string {
  if (review.phase === 'completed') {
    if (review.error) {
      return 'Check publication'
    }
    return review.preview ? 'Review complete' : 'Published'
  }
  if (review.phase === 'incomplete' && verificationPending(review.result)) {
    return 'Verification pending'
  }
  return PHASE_LABEL[review.phase]
}

export type PostingState = 'private' | 'posted' | 'check' | 'pending' | 'none'

/**
 * Whether a run's result is private or reached GitHub. Only a finished, unflawed non-preview run
 * counts as posted; one that finished with a publication error needs a check instead of a claim.
 */
export function postingState(review: Pick<Review, 'phase' | 'preview' | 'error'>): PostingState {
  if (review.preview) {
    return 'private'
  }
  if (review.phase === 'completed') {
    return review.error ? 'check' : 'posted'
  }
  return isActive(review.phase) ? 'pending' : 'none'
}

export const POSTING_LABEL: Record<PostingState, string> = {
  private: 'Private',
  posted: 'Posted',
  check: 'Check publication',
  pending: 'Not posted yet',
  none: 'Not posted',
}

export const SEVERITY_RANK: Record<Severity, number> = { critical: 0, major: 1, minor: 2 }

export function sortFindings<T extends { severity: Severity; path: string; line: number }>(
  findings: ReadonlyArray<T>,
): Array<T> {
  return [...findings].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      a.path.localeCompare(b.path) ||
      a.line - b.line,
  )
}

/** Activity is replayed from a durable log; drop duplicates and keep id order. */
export function normalizeActivity(activity: ReadonlyArray<Activity>): Array<Activity> {
  const seen = new Map<number, Activity>()
  for (const a of activity) {
    seen.set(a.id, a)
  }
  return [...seen.values()].sort((a, b) => a.id - b.id)
}

export function latestActivity(review: Pick<Review, 'activity'>): Activity | undefined {
  let best: Activity | undefined
  for (const a of review.activity) {
    if (!best || a.id > best.id) {
      best = a
    }
  }
  return best
}

export function reviewElapsedMs(
  review: Pick<Review, 'createdAt' | 'updatedAt' | 'phase'>,
  now: number,
) {
  const start = Date.parse(review.createdAt)
  const end = isActive(review.phase) ? now : Date.parse(review.updatedAt)
  if (Number.isNaN(start) || Number.isNaN(end)) {
    return 0
  }
  return Math.max(0, end - start)
}

/** What a counter counts depends on the phase that reported it. */
export type CountKind = 'files' | 'groups' | 'checks' | 'items'

export interface ProgressCount {
  completed: number
  total: number
  kind: CountKind
}

/**
 * A real counter from one activity row, or undefined. A malformed one (negative, fractional,
 * more done than total) is dropped instead of drawn, so it can never look finished.
 */
export function readCount(
  a: Pick<Activity, 'phase' | 'completed' | 'total' | 'files'> | undefined,
): ProgressCount | undefined {
  return readFiles(a) ?? readUnits(a)
}

type CountRow = Pick<Activity, 'phase' | 'completed' | 'total' | 'files'>

function validCount(completed: unknown, total: unknown): [number, number] | undefined {
  return typeof completed === 'number' &&
    typeof total === 'number' &&
    Number.isSafeInteger(completed) &&
    Number.isSafeInteger(total) &&
    total > 0 &&
    completed >= 0 &&
    completed <= total
    ? [completed, total]
    : undefined
}

/** Files checked so far, reported by investigation rows only. */
export function readFiles(a: CountRow | undefined): ProgressCount | undefined {
  const c =
    a?.phase === 'investigating' ? validCount(a.files?.completed, a.files?.total) : undefined
  return c && { completed: c[0], total: c[1], kind: 'files' }
}

/** The phase's own unit: review groups while investigating, checks while verifying. */
export function readUnits(a: CountRow | undefined): ProgressCount | undefined {
  const c = a && validCount(a.completed, a.total)
  if (!a || !c) {
    return undefined
  }
  const kind: CountKind =
    a.phase === 'investigating' ? 'groups' : a.phase === 'verifying' ? 'checks' : 'items'
  return { completed: c[0], total: c[1], kind }
}

/** "2 of 5 groups" while investigating, "1 of 3 checked" while verifying. */
export function countLabel(count: ProgressCount): string {
  const base = `${count.completed} of ${count.total}`
  switch (count.kind) {
    case 'files':
      return `${base} ${count.total === 1 ? 'file' : 'files'}`
    case 'groups':
      return `${base} ${count.total === 1 ? 'group' : 'groups'}`
    case 'checks':
      return `${base} checked`
    default:
      return base
  }
}

/** Compact form for narrow rows: "2/5 groups", "1/3 checks". */
export function countShort(count: ProgressCount): string {
  const base = `${count.completed}/${count.total}`
  if (count.kind === 'files') {
    return `${base} files`
  }
  return count.kind === 'groups'
    ? `${base} groups`
    : count.kind === 'checks'
      ? `${base} checks`
      : base
}

export interface PhaseCounts {
  files?: ProgressCount
  units?: ProgressCount
}

/**
 * The newest real counters reported during the current phase. Tool and note rows between two
 * counter rows carry none, so reading only the latest row made the count flicker away. Each
 * counter is taken from its own newest valid row; earlier phases never leak in.
 */
export function phaseCounts(review: Pick<Review, 'activity' | 'phase'>): PhaseCounts {
  if (!isActive(review.phase)) {
    return {}
  }
  const counts: PhaseCounts = {}
  const rows = normalizeActivity(review.activity)
  for (let i = rows.length - 1; i >= 0 && !(counts.files && counts.units); i--) {
    const row = rows[i]
    if (row?.phase !== review.phase) {
      continue
    }
    counts.files ??= readFiles(row)
    counts.units ??= readUnits(row)
  }
  return counts
}

/** One real count for the header and list, steady through tool events, never a percentage. */
export function progressCount(review: Pick<Review, 'activity' | 'phase'>) {
  const { files, units } = phaseCounts(review)
  return files ?? units
}

export type Notice = 'retrying' | 'waiting-provider'

/** The contract has no explicit retry state; read it from the latest message only. */
export function activityNotice(review: Pick<Review, 'activity' | 'phase'>): Notice | undefined {
  if (!isActive(review.phase)) {
    return undefined
  }
  const a = latestActivity(review)
  if (!a) {
    return undefined
  }
  if (/\bretry(ing)?\b/i.test(a.message)) {
    return 'retrying'
  }
  if (/waiting (for|on) (the )?(provider|model)|rate.?limit|\b429\b/i.test(a.message)) {
    return 'waiting-provider'
  }
  return undefined
}

export const NOTICE_LABEL: Record<Notice, string> = {
  retrying: 'Retrying',
  'waiting-provider': 'Waiting for provider',
}

export function findingKey(f: {
  path: string
  line: number
  title: string
  failureScenario?: string
}) {
  return JSON.stringify([f.path, f.line, f.title, f.failureScenario])
}

export function prLabel(review: Pick<Review, 'repo' | 'pr'>) {
  return `${review.repo}#${review.pr.number}`
}
