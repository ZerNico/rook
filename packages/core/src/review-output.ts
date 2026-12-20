import type { Finding, FollowUp, ReviewResult } from './index'

/** A recheck can confirm an earlier problem without adding a new finding. */
export const earlierConcern = ({ status }: FollowUp['findings'][number]) =>
  status === 'still-present' || status === 'unconfirmed' || status === 'outdated'

/** Presentation only. Never change the scenario used for finding and thread identity. */
export const hasSeparateScenario = (finding: Finding) => {
  const scenario = finding.failureScenario.trim()
  return scenario !== '' && scenario !== finding.explanation.trim()
}

/** Drop a pass's mechanical warning when displaying a gap separately or
 * combining completed passes. Older follow-ups prefixed it as an update. */
export const withoutCoverageWarning = (summary: string) =>
  summary
    .trim()
    .replace(
      /(?:^|\n\n)(?:Updated areas: )?(?:This review is incomplete\.|Incomplete review:)[\s\S]*?(?=\n\nAlso in this pull request: |$)/,
      '',
    )
    .trim()

/** The stored diagnostic list includes unfinished checks under Rook's fixed
 * prefix. The coverage ledger, not the wording, still determines completion. */
export const notVerified = (entry: { reason: string }) => entry.reason.startsWith('Not verified')

export function proposalGroups(result: Pick<ReviewResult, 'rejected' | 'complete' | 'coverage'>) {
  const pending: ReviewResult['rejected'] = []
  const setAside: ReviewResult['rejected'] = []
  const limit = result.complete ? 0 : (result.coverage?.unverified ?? Infinity)
  for (const entry of result.rejected) {
    if (pending.length < limit && notVerified(entry)) {
      pending.push(entry)
    } else {
      setAside.push(entry)
    }
  }
  return { pending, setAside }
}
