import type { ReviewResult, ThreadOutcome } from '@rook/core'
import { formatCount } from './format'

type FollowUp = NonNullable<ReviewResult['followUp']>
type ChangeMap = NonNullable<ReviewResult['changeMap']>
export type LifecycleStatus = FollowUp['findings'][number]['status']

/** Worst first: what still needs a look comes before what is settled. */
export const LIFECYCLE_ORDER: ReadonlyArray<LifecycleStatus> = [
  'still-present',
  'unconfirmed',
  'outdated',
  'new',
  'addressed',
]

export const LIFECYCLE_LABEL: Record<LifecycleStatus, string> = {
  new: 'New',
  'still-present': 'Still present',
  addressed: 'Addressed',
  outdated: 'Code moved',
  unconfirmed: 'Not rechecked',
}

/** What each state means. `unconfirmed` is not `addressed`, and `outdated` is not a fix either. */
export const LIFECYCLE_HELP: Record<LifecycleStatus, string> = {
  new: 'First reported in this review.',
  'still-present': 'Reported before and found again.',
  addressed: 'Reported before and no longer applies.',
  outdated:
    'Reported before, but that code changed and Rook couldn’t match it. Check it yourself, then resolve the thread on GitHub.',
  unconfirmed:
    'Rook couldn’t tell whether this was fixed. Check it yourself, then resolve the thread on GitHub.',
}

/**
 * Earlier concerns this review did not confirm as resolved. These keep the review from reading as
 * clean even when it reports nothing new.
 */
const UNRESOLVED: ReadonlySet<LifecycleStatus> = new Set([
  'still-present',
  'unconfirmed',
  'outdated',
])

export interface FollowUpGroup {
  status: LifecycleStatus
  label: string
  help: string
  /** `index` is the entry's place in the follow-up list, which thread outcomes refer to. */
  items: Array<FollowUp['findings'][number] & { index: number }>
}

export interface FollowUpModel {
  previousId: string
  head: string
  coverage: ReadonlyArray<{ key: string; label: string; value: string; hint: string }>
  groups: Array<FollowUpGroup>
  /** Earlier concerns not confirmed as fixed. */
  unresolved: number
  total: number
  /** "2 still present · 1 not rechecked", the compact line above the details. */
  summary: string
}

export function followUpModel(result: Pick<ReviewResult, 'followUp'> | undefined) {
  const f = result?.followUp
  if (!f) {
    return undefined
  }
  const groups = LIFECYCLE_ORDER.flatMap((status): Array<FollowUpGroup> => {
    const items = f.findings.flatMap((x, index) => (x.status === status ? [{ ...x, index }] : []))
    return items.length
      ? [{ status, label: LIFECYCLE_LABEL[status], help: LIFECYCLE_HELP[status], items }]
      : []
  })
  const unresolved = f.findings.filter((x) => UNRESOLVED.has(x.status)).length
  return {
    previousId: f.previousId,
    head: f.head,
    coverage: [
      {
        key: 'changed',
        label: 'New changes',
        value: formatCount(f.changedFiles),
        hint: 'Files changed since the previous review.',
      },
      {
        key: 'impacted',
        label: 'Impacted',
        value: formatCount(f.impactedFiles),
        hint: 'Files affected by the new changes.',
      },
      {
        key: 'reused',
        label: 'Reused',
        value: formatCount(f.reusedFiles),
        hint: 'Files unchanged since the previous review.',
      },
    ],
    groups,
    unresolved,
    total: f.findings.length,
    summary: groups.map((g) => `${g.items.length} ${g.label.toLowerCase()}`).join(' · '),
  } satisfies FollowUpModel
}

export interface ChangeMapModel {
  stats: ReadonlyArray<{ key: string; label: string; value: string }>
  areas: ChangeMap['areas']
  contracts: ChangeMap['contracts']
}

export function changeMapModel(result: Pick<ReviewResult, 'changeMap'> | undefined) {
  const m = result?.changeMap
  if (!m) {
    return undefined
  }
  return {
    stats: [
      { key: 'files', label: 'Files', value: formatCount(m.files) },
      { key: 'links', label: 'Links', value: formatCount(m.links) },
      { key: 'contracts', label: 'Likely contracts', value: formatCount(m.contracts.length) },
    ],
    areas: m.areas.toSorted((a, b) => b.files - a.files || a.path.localeCompare(b.path)),
    contracts: m.contracts,
  } satisfies ChangeMapModel
}

const STAYS_OPEN: Record<string, string> = {
  disputed: 'The thread stays open because someone replied after this review started.',
  reopened: 'The thread stays open because someone reopened it.',
  paused: 'The thread stays open because automatic reviews are paused on this pull request.',
  off: 'The thread stays open because resolving addressed threads is off for this repository.',
  unmatched: 'Rook couldn’t match this to a single thread on GitHub, so it stays open.',
  denied: 'GitHub didn’t let Rook reply, so the thread stays open.',
  stale: 'The thread stays open because the pull request changed since this review.',
  moved: 'The thread stays open because the pull request changed since this review.',
  closed: 'The thread stays open because the pull request is closed.',
}

/**
 * What Rook did on GitHub for a finding it verified as fixed. Addressed is not the same as
 * resolved, so this says what actually happened to the thread.
 */
export function threadNote(outcome: ThreadOutcome): { label: string; detail?: string } {
  switch (outcome.state) {
    case 'waiting':
      return {
        label: 'Resolving on GitHub',
        detail: 'Rook will reply in the thread and resolve it.',
      }
    case 'resolved':
      return outcome.reason === 'already-resolved'
        ? { label: 'Thread resolved', detail: 'Someone resolved the thread before Rook did.' }
        : { label: 'Thread resolved', detail: 'Rook replied with where it checked the fix.' }
    case 'replied':
      return {
        label: 'Reply posted',
        detail: 'GitHub didn’t let Rook resolve the thread, so it is still open.',
      }
    case 'unconfirmed':
      return {
        label: 'Not confirmed',
        detail: 'Rook couldn’t confirm what happened on GitHub. Check the thread.',
      }
    case 'open':
      return {
        label: 'Thread left open',
        detail: STAYS_OPEN[outcome.reason ?? ''] ?? 'The thread stays open.',
      }
  }
}
