import type { ReviewCoverage, ReviewResult } from '@rook/core'
import { formatCount } from './format'

/**
 * Display model for the counters a run reports about its own coverage. Historical results have
 * none, so a missing or malformed value yields nothing at all instead of invented zeros.
 */
export interface CoverageRow {
  key: 'files' | 'lines' | 'groups' | 'retries' | 'window'
  label: string
  value: string
  /** True when the run reported fewer done than planned. */
  short?: boolean
}

export interface CoverageModel {
  rows: Array<CoverageRow>
  /** Anything planned that was not reported as done, or a run that did not complete. */
  partial: boolean
  note: string
}

const count = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

function valid(c: ReviewCoverage | undefined): c is ReviewCoverage {
  return (
    Boolean(c) &&
    count(c?.groupsPlanned) &&
    count(c?.groupsCompleted) &&
    count(c?.filesPlanned) &&
    count(c?.filesCompleted) &&
    count(c?.changedLines) &&
    count(c?.reviewedLines) &&
    count(c?.contextRetries) &&
    count(c?.contextWindowTokens)
  )
}

export function coverageModel(
  result: Pick<ReviewResult, 'coverage' | 'complete'> | undefined,
): CoverageModel | undefined {
  const c = result?.coverage
  if (!result || !valid(c)) {
    return undefined
  }
  const filesShort = c.filesCompleted < c.filesPlanned
  const linesShort = c.reviewedLines < c.changedLines
  const groupsShort = c.groupsCompleted < c.groupsPlanned
  const rows: Array<CoverageRow> = [
    {
      key: 'files',
      label: 'Files',
      value: `${formatCount(c.filesCompleted)} of ${formatCount(c.filesPlanned)}`,
      short: filesShort,
    },
    {
      key: 'lines',
      label: 'Changed lines',
      value: `${formatCount(c.reviewedLines)} of ${formatCount(c.changedLines)}`,
      short: linesShort,
    },
    {
      key: 'groups',
      label: 'Groups',
      value: `${formatCount(c.groupsCompleted)} of ${formatCount(c.groupsPlanned)}`,
      short: groupsShort,
    },
    { key: 'retries', label: 'Context retries', value: formatCount(c.contextRetries) },
    {
      key: 'window',
      label: 'Request window',
      value: `${formatCount(c.contextWindowTokens)} tokens`,
    },
  ]
  const partial = !result.complete || filesShort || linesShort || groupsShort
  return {
    rows,
    partial,
    note: partial
      ? 'Some planned work was not reported as finished. Treat anything not covered as unreviewed.'
      : 'Counts reported by the run. They show what was attempted, not that nothing was missed.',
  }
}
