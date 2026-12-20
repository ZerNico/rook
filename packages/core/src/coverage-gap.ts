// When an automatic review that did not finish may still be posted. Browser-safe, plain TS. The
// server, the publisher and the web preview share this rule so they never disagree.
import { hasCompleteCoverage } from './model-limits'
import type { ReviewCoverage } from './model-limits'
import { notVerified } from './review-output'

/**
 * Share of the changed lines an unfinished automatic review must have checked to be posted with
 * a note on its gap, when it has no verified finding. Lines carried forward from an earlier
 * review do not count: the share is over the lines this run was responsible for. With at least
 * one verified finding the review is posted whatever the share, so the finding is not lost, as
 * long as the run checked some of its own lines.
 */
export const GAP_PUBLISH_SHARE = 0.8

export interface CoverageGap {
  reviewedLines: number
  changedLines: number
  /** Files that earned no coverage with Rook's own reason. A pure rename has 0 lines. */
  files: Array<{ path: string; lines: number; reason: string }>
  /** Possible issues that could not be verified, so they are not posted. */
  unverified: number
}

/** Verification is unfinished, but no eligible change was skipped. */
export const verificationPending = (
  result?: Pick<GapSource, 'coverage' | 'complete' | 'diagnostics'>,
) => {
  const c = result?.coverage
  return (
    !!c &&
    !result?.complete &&
    (c.unverified ?? 0) > 0 &&
    c.filesCompleted === c.filesPlanned &&
    c.groupsCompleted === c.groupsPlanned &&
    c.reviewedLines === c.changedLines &&
    !result?.diagnostics?.stops.some((s) => s.code === 'coverage')
  )
}

interface GapSource {
  complete: boolean
  coverage?: ReviewCoverage
  findings: ReadonlyArray<unknown>
  rejected: ReadonlyArray<{ reason: string }>
  skipped: ReadonlyArray<{ path: string; reason: string; lines?: number }>
  diagnostics?: { stops: ReadonlyArray<{ code: string }> }
}

const count = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

/**
 * The gap of an unfinished review that may still be posted automatically, or undefined when it
 * may not. Every missing line must belong to a listed file, so the note can name all of it. A
 * review that left files out for size limits has gaps without a line count and never qualifies.
 */
export function publishableGap(result: GapSource): CoverageGap | undefined {
  const c = result.coverage
  if (hasCompleteCoverage(result) || !c || !result.diagnostics) {
    return undefined
  }
  if (
    ![c.changedLines, c.reviewedLines, c.filesPlanned, c.filesCompleted].every(count) ||
    c.changedLines === 0 ||
    c.reviewedLines > c.changedLines ||
    c.filesCompleted > c.filesPlanned ||
    result.diagnostics.stops.some((s) => s.code === 'coverage')
  ) {
    return undefined
  }
  const reused = c.reusedLines ?? 0
  if (!count(reused) || reused > c.reviewedLines) {
    return undefined
  }
  const files = result.skipped.flatMap((s) =>
    s.lines !== undefined && count(s.lines)
      ? [{ path: s.path, lines: s.lines, reason: s.reason }]
      : [],
  )
  if (files.reduce((n, f) => n + f.lines, 0) !== c.changedLines - c.reviewedLines) {
    return undefined
  }
  const unverified = c.unverified ?? result.rejected.filter(notVerified).length
  // A note with nothing to name would only say the review is partial.
  if (files.length === 0 && unverified === 0) {
    return undefined
  }
  const own = c.changedLines - reused
  const checked = c.reviewedLines - reused
  if (own > 0 && checked === 0) {
    return undefined
  }
  if (result.findings.length === 0 && checked < GAP_PUBLISH_SHARE * own) {
    return undefined
  }
  return { reviewedLines: c.reviewedLines, changedLines: c.changedLines, files, unverified }
}
