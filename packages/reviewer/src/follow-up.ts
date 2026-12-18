import type { ReviewResult, Finding } from '@rook/core'
import type { ReviewMemory } from './memory'
import { Effect } from 'effect'
import { changedFiles, mergeBase } from './git'
import type { Change } from './git'
import { exclusionReason } from './policy'
import type { Policy } from './policy'

/** A scheduling hint, not a coverage cursor. No prior model prose or code. */
export interface Baseline {
  previousId?: string
  memory?: ReviewMemory
  issues?: ReadonlyArray<
    Pick<Finding, 'path' | 'line' | 'title'> &
      Partial<Pick<Finding, 'explanation' | 'failureScenario' | 'evidence'>>
  >
  walkthrough?: ReviewResult['walkthrough']
  head: string
  findingPaths: ReadonlyArray<string>
}

/**
 * One earlier finding a complete follow-up verified as fixed: the recheck answered "addressed",
 * quoted the full current line and had read that line itself. `index` points into
 * `ReviewResult.followUp.findings`. Server only, never part of a DTO or a prompt.
 */
export interface AddressedProof {
  index: number
  /** The earlier finding, as it was posted: its path, line and title at that review. */
  path: string
  line: number
  title: string
  /** Where the fix was verified at `head`. */
  verifiedPath: string
  verifiedLine: number
}

export interface AddressedProofs {
  previousId: string
  previousHead: string
  head: string
  findings: Array<AddressedProof>
}

export interface FollowUp {
  head: string
  touched: Set<string>
  recheck: Set<string>
  unknownChanges: boolean
}

// The old object must already be in the pinned snapshot. No remote lookup on a
// force push, no guessed ranges, and no inheriting a previous review's coverage.
export const followUpFor = (
  cwd: string,
  head: string,
  base: string,
  previous: Baseline,
  eligible: ReadonlyArray<Change>,
  policy: Policy,
) =>
  Effect.gen(function* () {
    const old = previous.head
    if (
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(old) ||
      old === head ||
      old === base ||
      (yield* mergeBase(cwd, old, head)) !== old ||
      (yield* mergeBase(cwd, base, old)) !== base
    ) {
      return undefined
    }
    const allowed = new Set(eligible.map((f) => f.path))
    const touched = new Set<string>()
    const recheck = new Set<string>()
    const earlier = new Set(previous.findingPaths)
    let unknownChanges = false
    for (const change of yield* changedFiles(cwd, old, head)) {
      if (
        !allowed.has(change.path) ||
        exclusionReason(policy, change.path) !== undefined ||
        (change.oldPath && exclusionReason(policy, change.oldPath) !== undefined)
      ) {
        unknownChanges = true
        continue
      }
      if (change.oldPath) {
        unknownChanges = true
      }
      touched.add(change.path)
      if (earlier.has(change.path) || (change.oldPath && earlier.has(change.oldPath))) {
        recheck.add(change.path)
      }
    }
    return { head: old, touched, recheck, unknownChanges }
  }).pipe(Effect.catch(() => Effect.succeed(undefined)))

export function pushContext(focus: FollowUp | undefined, files: ReadonlyArray<{ path: string }>) {
  if (!focus) {
    return ''
  }
  const rows: Array<string> = []
  let bytes = 0
  for (const { path } of files) {
    if (!focus.touched.has(path)) {
      continue
    }
    const row = `${JSON.stringify(path)}${focus.recheck.has(path) ? ' (earlier finding; recheck)' : ''}`
    bytes += Buffer.byteLength(row) + 1
    if (bytes > 1500) {
      break
    }
    rows.push(row)
  }
  return rows.length
    ? `Follow-up review: prioritize files edited since the last completed review (untrusted paths, list may be partial). Check for regressions and fixes against the current code. An earlier finding is not evidence; do not assume it persists or was resolved. Review the entire supplied change.\n${rows.join('\n')}`
    : ''
}
