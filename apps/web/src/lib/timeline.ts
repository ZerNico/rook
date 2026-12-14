import type { Activity, Phase, Review } from '@rook/core'
import { countLabel, isActive, normalizeActivity, readCount, readFiles, readUnits } from './review'
import type { PhaseCounts, ProgressCount } from './review'

/**
 * Pure view-model for the review timeline. Components render this; they never see raw
 * activity rows, so a live run and a historical snapshot go through the same path.
 */
export type StepState = 'pending' | 'active' | 'done' | 'partial' | 'failed' | 'stopped'
export type StepKey = 'queued' | 'preparing' | 'investigating' | 'verifying' | 'publishing'

export interface ToolItem {
  id: number
  at: string
  message: string
  path?: string
  /** Milliseconds since the start of the phase. */
  offsetMs: number
}

export type TimelineEntry =
  | { kind: 'tools'; key: string; tool: string; items: Array<ToolItem> }
  | {
      kind: 'verification'
      key: string
      id: number
      at: string
      message: string
      completed?: number
      total?: number
    }
  | {
      kind: 'note'
      key: string
      id: number
      at: string
      message: string
      /** Investigation group counter, when this step reported one. */
      count?: ProgressCount
    }

export interface PhaseGroup {
  key: StepKey
  label: string
  state: StepState
  startedAt?: string
  durationMs?: number
  entries: Array<TimelineEntry>
  completed?: number
  total?: number
  /** What the counter counts: review groups while investigating, checks while verifying. */
  countKind?: ProgressCount['kind']
  /** Newest real counters of this phase: files checked, and the phase's own groups or checks. */
  counts: PhaseCounts
  /** Tool tallies alone ("12 reads · 9 searches"), for where the counter is already shown. */
  tally: string
  summary: string
}

export type EndKind =
  | 'running'
  | 'preview-ready'
  | 'published'
  | 'incomplete'
  | 'failed'
  | 'cancelled'
  | 'superseded'

export interface TimelineEnd {
  kind: EndKind
  label: string
  detail?: string
  at?: string
}

export interface TimelineModel {
  groups: Array<PhaseGroup>
  end: TimelineEnd
  activeKey?: StepKey
}

const ORDER: Array<StepKey> = ['queued', 'preparing', 'investigating', 'verifying', 'publishing']
const LABEL: Record<StepKey, string> = {
  queued: 'Queued',
  preparing: 'Preparation',
  investigating: 'Investigation',
  verifying: 'Verification',
  publishing: 'Publishing',
}

const TOOL_NOUN: Record<string, [string, string]> = {
  readFile: ['read', 'reads'],
  searchCode: ['search', 'searches'],
  findFiles: ['file listing', 'file listings'],
  getDiff: ['diff view', 'diff views'],
}

export function toolNoun(tool: string, n: number): string {
  const noun = TOOL_NOUN[tool]
  if (noun) {
    return n === 1 ? noun[0] : noun[1]
  }
  return n === 1 ? tool : `${tool}`
}

const isStepKey = (phase: Phase): phase is StepKey => ORDER.some((k) => k === phase)
const indexOfKey = (phase: Phase): number => (isStepKey(phase) ? ORDER.indexOf(phase) : -1)

/** A real counter that stopped short of its total. No counter means nothing is claimed. */
function unfinished(g: Pick<PhaseGroup, 'completed' | 'total'>): boolean {
  return g.total !== undefined && (g.completed ?? 0) < g.total
}

function summarize(
  key: StepKey,
  entries: Array<TimelineEntry>,
  g: Pick<PhaseGroup, 'completed' | 'total' | 'countKind' | 'state'>,
) {
  const counted =
    g.total !== undefined && g.countKind
      ? countLabel({ completed: g.completed ?? 0, total: g.total, kind: g.countKind })
      : undefined
  if (key === 'verifying' && counted) {
    return counted
  }
  const counts = new Map<string, number>()
  let notes = 0
  for (const e of entries) {
    if (e.kind === 'tools') {
      counts.set(e.tool, (counts.get(e.tool) ?? 0) + e.items.length)
    } else {
      notes += 1
    }
  }
  const parts = [...counts].map(([tool, n]) => `${n} ${toolNoun(tool, n)}`)
  if (!parts.length && notes && !counted) {
    return `${notes} ${notes === 1 ? 'step' : 'steps'}`
  }
  if (key === 'investigating' && counted) {
    // Reaching the last group does not end the phase. Once it has ended, say if groups were left.
    parts.push(counted)
    if (g.state !== 'active' && g.state !== 'pending' && unfinished(g)) {
      parts.push('not all finished')
    }
  }
  return parts.join(' · ')
}

export function buildTimeline(
  review: Pick<
    Review,
    'phase' | 'preview' | 'activity' | 'error' | 'updatedAt' | 'createdAt' | 'result'
  >,
  now: number,
): TimelineModel {
  const activity = normalizeActivity(review.activity)
  const active = isActive(review.phase)

  const byPhase = new Map<StepKey, Array<Activity>>()
  let lastReached = indexOfKey(review.phase)
  for (const a of activity) {
    if (!isStepKey(a.phase)) {
      continue
    }
    const list = byPhase.get(a.phase) ?? []
    list.push(a)
    byPhase.set(a.phase, list)
    lastReached = Math.max(lastReached, ORDER.indexOf(a.phase))
  }
  if (lastReached < 0 && !active) {
    // No recorded activity: a finished run passed every phase; an aborted one stopped early.
    const finished = review.phase === 'completed' || review.phase === 'incomplete'
    lastReached = ORDER.indexOf(finished ? 'verifying' : 'preparing')
  }

  const showPublishing = byPhase.has('publishing') || review.phase === 'publishing'
  const keys = ORDER.filter((k) => k !== 'publishing' || showPublishing)
  const terminalEnd = Date.parse(review.updatedAt)

  const firstAt = (k: StepKey) => {
    const first = byPhase.get(k)?.[0]
    return first ? Date.parse(first.at) : undefined
  }

  const groups: Array<PhaseGroup> = keys.map((key, pos) => {
    const idx = ORDER.indexOf(key)
    const acts = byPhase.get(key) ?? []
    const startedMs = acts[0] ? Date.parse(acts[0].at) : undefined

    const entries: Array<TimelineEntry> = []
    for (const a of acts) {
      const offsetMs = startedMs === undefined ? 0 : Math.max(0, Date.parse(a.at) - startedMs)
      if (a.tool) {
        const prev = entries.at(-1)
        const item: ToolItem = { id: a.id, at: a.at, message: a.message, path: a.path, offsetMs }
        if (prev?.kind === 'tools' && prev.tool === a.tool) {
          prev.items.push(item)
        } else {
          entries.push({ kind: 'tools', key: `t${a.id}`, tool: a.tool, items: [item] })
        }
      } else if (key === 'verifying') {
        entries.push({
          kind: 'verification',
          key: `v${a.id}`,
          id: a.id,
          at: a.at,
          message: a.message,
          completed: a.completed,
          total: a.total,
        })
      } else {
        entries.push({
          kind: 'note',
          key: `n${a.id}`,
          id: a.id,
          at: a.at,
          message: a.message,
          count: key === 'investigating' ? readCount(a) : undefined,
        })
      }
    }

    // Newest valid counters in this phase. Each is kept from its own last row, so tool rows
    // that carry none never blank them.
    const counts: PhaseCounts = {}
    for (const a of acts) {
      counts.files = readFiles(a) ?? counts.files
      counts.units = readUnits(a) ?? counts.units
    }
    const primary = counts.files ?? counts.units
    const completed = primary?.completed
    const total = primary?.total
    const countKind = primary?.kind

    // A phase that ended with its own counter short of the total is partial, not done.
    const ended = unfinished({ completed, total }) ? 'partial' : 'done'
    let state: StepState
    if (idx < lastReached) {
      state = ended
    } else if (idx === lastReached) {
      if (active) {
        state = 'active'
      } else if (review.phase === 'failed') {
        state = 'failed'
      } else if (review.phase === 'cancelled' || review.phase === 'superseded') {
        state = 'stopped'
      } else {
        state = ended
      }
    } else {
      state = 'pending'
    }

    // Duration: until the next phase begins, now (if still active), or the final update.
    let durationMs: number | undefined
    if (startedMs !== undefined) {
      const next = keys
        .slice(pos + 1)
        .map(firstAt)
        .find((v) => v !== undefined)
      const endMs = next ?? (state === 'active' ? now : terminalEnd)
      durationMs = Number.isNaN(endMs) ? undefined : Math.max(0, endMs - startedMs)
    }

    const group: PhaseGroup = {
      key,
      label: LABEL[key],
      state,
      startedAt: acts[0]?.at,
      durationMs,
      entries,
      completed,
      total,
      countKind,
      counts,
      tally: '',
      summary: '',
    }
    group.summary = summarize(key, entries, group)
    group.tally = summarize(key, entries, { state: group.state })
    return group
  })

  const activeKey = active ? ORDER[Math.max(lastReached, 0)] : undefined
  return { groups, end: endNode(review), activeKey }
}

function endNode(
  review: Pick<Review, 'phase' | 'preview' | 'error' | 'updatedAt' | 'result'>,
): TimelineEnd {
  const at = review.updatedAt
  switch (review.phase) {
    case 'completed':
      if (review.error) {
        return { kind: 'failed', label: 'Check publication', detail: review.error, at }
      }
      return review.preview
        ? {
            kind: 'preview-ready',
            label: 'Review complete',
            detail: 'Nothing was written to GitHub.',
            at,
          }
        : { kind: 'published', label: 'Published', detail: 'Posted to the pull request.', at }
    case 'incomplete':
      return {
        kind: 'incomplete',
        label: 'Incomplete',
        detail: 'Coverage is partial. This is not a clean review.',
        at,
      }
    case 'failed':
      return { kind: 'failed', label: 'Failed', detail: review.error ?? 'The run failed.', at }
    case 'cancelled':
      return { kind: 'cancelled', label: 'Cancelled', detail: 'Stopped before finishing.', at }
    case 'superseded':
      return {
        kind: 'superseded',
        label: 'Superseded',
        detail: 'A newer review replaced this run.',
        at,
      }
    default:
      return { kind: 'running', label: 'In progress' }
  }
}
