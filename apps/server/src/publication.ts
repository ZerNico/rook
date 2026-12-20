// Publishing a saved series is a projection, never a rewrite of any pass's
// findings, coverage, cost or private checkpoint. Only follow parent IDs.
import { createHash } from 'node:crypto'
import {
  hasCompleteCoverage,
  mergeNotes,
  parseNotes,
  publishableGap,
  renderNotes,
} from '@rook/core'
import type { Publication, ReleaseNote, Repository, Review, ReviewResult } from '@rook/core'
import type { ReviewRow } from './db/store'

export const publishable = (r: Review) =>
  r.preview &&
  r.phase === 'completed' &&
  !r.error &&
  !r.pr.fork &&
  !r.pr.draft &&
  r.result !== undefined &&
  hasCompleteCoverage(r.result)

/**
 * An automatic review that was posted with a gap. Its continued series may still post once it
 * completes, replacing the partial post.
 */
export const postedWithGap = (
  row: Pick<ReviewRow, 'trigger' | 'preview' | 'phase' | 'publication' | 'result'>,
) =>
  row.trigger !== 'manual' &&
  !row.preview &&
  row.phase === 'incomplete' &&
  row.publication === 'published' &&
  row.result !== null &&
  publishableGap(row.result) !== undefined

/** Bind confirmation to the exact generated content, account, installation and revision. */
export const planDigest = (r: Review, repo: Repository, hostIdentity: string, plan: Publication) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        1,
        r.id,
        r.repo,
        r.pr.number,
        r.pr.base,
        r.pr.baseSha,
        r.pr.headSha,
        hostIdentity,
        repo.id,
        repo.installationId,
        repo.pathFilters ?? [],
        plan.description,
        plan.body,
        plan.comments,
        plan.passes,
        // Appended only when set, so existing digests stay the same.
        ...(plan.descriptionAtPlaceholder ? [true] : []),
      ]),
    )
    .digest('hex')

// Keep defensive limits on history replay. Never publish a truncated projection.
export const MAX_PUBLICATION_PASSES = 512
export const MAX_PUBLICATION_BYTES = 32 * 1024 * 1024

/** Rows in reverse chronological order, starting at the selected terminal pass. */
export function seriesPublication(
  last: Review,
  rows: ReadonlyArray<ReviewRow>,
): Review | undefined {
  const ledger = last.series
  if (
    !ledger?.previousId ||
    !last.result ||
    !hasCompleteCoverage(last.result) ||
    !last.result.coverage ||
    ledger.completedFiles !== ledger.totalFiles ||
    ledger.totalFiles === 0 ||
    rows.length !== ledger.pass ||
    rows.length > MAX_PUBLICATION_PASSES
  ) {
    return undefined
  }
  const terminal = rows[0]
  if (
    !terminal ||
    terminal.id !== last.id ||
    terminal.trigger !== 'manual' ||
    !terminal.preview ||
    terminal.parentId !== ledger.previousId
  ) {
    return undefined
  }
  let findingsCount = 0
  let files = 0
  let lines = 0
  const findings: ReviewResult['findings'] = []
  const descriptions = new Map<string, string>()
  const summaries: Array<string> = []
  const notes: Array<ReadonlyArray<ReleaseNote>> = []
  const patches: Array<string> = []
  const ids = new Set<string>()
  let previous: string | null = null
  let completePatch = false
  let pending = 0
  for (const [index, row] of [...rows].reverse().entries()) {
    const s = row.series
    const r = row.result
    if (
      !s ||
      !r ||
      !r.coverage ||
      // A verification-only continuation uses the earlier pass's patch for anchors.
      (!row.diff &&
        !(
          index > 0 &&
          row.diff === '' &&
          r.coverage.filesPlanned === 0 &&
          r.coverage.changedLines === 0 &&
          pending > 0
        )) ||
      row.parentId !== previous ||
      s.pass !== index + 1 ||
      ids.has(row.id) ||
      row.repositoryId !== terminal.repositoryId ||
      row.repo !== last.repo ||
      row.number !== last.pr.number ||
      row.pr.number !== last.pr.number ||
      row.pr.base !== last.pr.base ||
      row.pr.headSha !== last.pr.headSha ||
      row.headSha !== last.pr.headSha ||
      row.pr.baseSha !== last.pr.baseSha ||
      row.baseSha !== last.pr.baseSha ||
      row.pr.draft ||
      row.pr.fork ||
      row.providerId !== terminal.providerId ||
      row.model !== last.model ||
      row.cancelRequested ||
      (index > 0 && (!row.preview || row.trigger !== 'manual')) ||
      (row.id !== last.id &&
        (row.phase !== 'incomplete' ||
          r.complete ||
          (row.publication !== 'none' && !(index === 0 && postedWithGap(row))))) ||
      s.priorFindings !== findingsCount ||
      s.completedFiles < files ||
      s.completedFiles > s.totalFiles ||
      s.reviewedLines < lines ||
      s.completedFiles - files > r.coverage.filesCompleted ||
      s.reviewedLines - lines > r.coverage.reviewedLines
    ) {
      return undefined
    }
    ids.add(row.id)
    previous = row.id
    pending = r.coverage.unverified ?? 0
    files = s.completedFiles
    lines = s.reviewedLines
    findingsCount += r.findings.length
    findings.push(...r.findings)
    for (const entry of r.walkthrough) {
      descriptions.set(entry.path, entry.description)
    }
    // Grouped notes merge across passes. Otherwise keep the first line of the prose summary,
    // without the reviewer's mechanical partial-coverage suffix.
    const grouped = parseNotes(r.summary)
    const summary = grouped ? undefined : r.summary.trim().split('\n')[0]?.trim()
    const warning =
      !r.complete && /^(?:This review is incomplete\.|Incomplete review:)/.test(summary ?? '')
    if (grouped) {
      notes.push(grouped.notes)
    } else if (summary && !warning && !summaries.includes(summary)) {
      summaries.push(summary)
    }
    if (!completePatch && row.diff) {
      patches.push(row.diff)
    }
    if (
      index === 0 &&
      r.coverage.filesPlanned === ledger.totalFiles &&
      r.coverage.changedLines === ledger.reviewedLines
    ) {
      completePatch = true
    }
  }
  if (
    files !== ledger.totalFiles ||
    lines !== ledger.reviewedLines ||
    findingsCount !== ledger.priorFindings + last.result.findings.length
  ) {
    return undefined
  }
  const result: ReviewResult = {
    ...last.result,
    findings,
    walkthrough: Array.from(descriptions, ([path, description]) => ({ path, description })),
    summary: [
      renderNotes(mergeNotes([], notes)),
      summaries.map((text) => (text.length > 360 ? `${text.slice(0, 357)}…` : text)).join(' '),
    ]
      .filter(Boolean)
      .join('\n\n'),
  }
  return { ...last, result, diff: patches.join('\n') }
}
