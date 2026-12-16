import type { ReviewResult } from '@rook/core'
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
  items: FollowUp['findings']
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
    const items = f.findings.filter((x) => x.status === status)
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
