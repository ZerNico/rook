// Deterministic tail of a review: which candidates go to verification, how much of the change was
// covered, whether the result is complete and how its summary and walkthrough read. Plain TS.
import type { Finding, ReviewCoverage, ReviewResult, ReviewStopCode } from '@rook/core'
import type { FileDiff } from './diff'
import type { Candidate } from './prompts'

/** How a stop reads in summaries and coverage reasons. */
export const STOP_TEXT: Record<ReviewStopCode, string> = {
  requests: 'request budget',
  tokens: 'token budget',
  tools: 'tool budget',
  time: 'time budget',
  turns: 'turn limit',
  output: 'output token limit',
  context: 'context limit',
  verifications: 'verification limit',
  coverage: 'size limits',
  provider: 'provider error',
  'invalid-output': 'invalid model output',
  'budget-reserve': 'budget kept for verification',
  'needs-context': 'additional context needed',
}

/** Added plus deleted lines. */
export const changedLinesOf = (files: ReadonlyArray<FileDiff>) =>
  files.reduce(
    (n, f) =>
      n + f.hunks.reduce((m, h) => m + h.lines.filter((l) => l.kind !== 'context').length, 0),
    0,
  )

/** File progress must not count a single slice as an entire large file.
 * Planner slices own disjoint changes; failed or clipped slices stay pending. */
export function fileProgress(files: ReadonlyArray<FileDiff>) {
  const left = new Map(files.map((f) => [f.path, Math.max(1, changedLinesOf([f]))]))
  return {
    credit({ part, checked, stopped }: DonePart) {
      for (const [i, file] of part.files.entries()) {
        if (stopped && !checked?.has(i + 1)) {
          continue
        }
        if (file.hunks.some((h) => h.lines.some((l) => l.kind !== 'context' && l.clipped))) {
          continue
        }
        const remaining = (left.get(file.path) ?? 0) - Math.max(1, changedLinesOf([file]))
        if (remaining <= 0) {
          left.delete(file.path)
        } else {
          left.set(file.path, remaining)
        }
      }
    },
    count: () => ({ completed: files.length - left.size, total: files.length }),
  }
}

const SEVERITY_RANK = { critical: 0, major: 1, minor: 2 } as const

const normalizeTitle = (t: string) =>
  t
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, ' ')
    .trim()

const titleKey = (path: string, title: string) => `${path}\0${normalizeTitle(title)}`

/**
 * Accepted candidates in stable severity order, and rejections in pool order. Checks apply in
 * order: invalid, duplicate of an accepted candidate (same path and title, or same anchor),
 * reported in an earlier review, minor under the chill profile. Paths are already normalized.
 */
export const selectCandidates = (
  screened: ReadonlyArray<{ candidate: Candidate; invalid: string | undefined }>,
  previous: ReadonlyArray<Pick<Finding, 'path' | 'title'>>,
  chill: boolean,
) => {
  const rejected: ReviewResult['rejected'] = []
  const accepted: Array<Candidate> = []
  const seen = new Set<string>()
  const earlier = new Set(previous.map((f) => titleKey(f.path, f.title)))
  for (const { candidate: c, invalid } of screened) {
    const key = titleKey(c.path, c.title)
    const anchor = `${c.path}:${c.line}`
    if (invalid) {
      rejected.push({ title: c.title, reason: `Invalid: ${invalid}` })
    } else if (seen.has(key) || seen.has(anchor)) {
      rejected.push({ title: c.title, reason: 'Duplicate of another candidate' })
    } else if (earlier.has(key)) {
      rejected.push({ title: c.title, reason: 'Already reported in an earlier review' })
    } else if (chill && c.severity === 'minor') {
      rejected.push({ title: c.title, reason: 'Minor issue omitted by the chill review profile' })
    } else {
      seen.add(key)
      seen.add(anchor)
      accepted.push(c)
    }
  }
  accepted.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
  return { accepted, rejected }
}

interface PartFiles {
  files: ReadonlyArray<FileDiff>
}

export interface DonePart {
  part: PartFiles & { changedLines: number }
  /** 1-based file entries explicitly completed in a partial one-batch assessment. */
  checked?: ReadonlySet<number>
  stopped: ReviewStopCode | undefined
}

export interface FailedPart {
  part: PartFiles
  reason: string
}

/**
 * Coverage by path: a file is complete only when every part holding any of its lines finished
 * without clipping. Stopped and clipped reasons from later parts replace earlier ones; a failed
 * part's reason only fills paths without one. `files` is the unsplit snapshot, the denominator.
 */
export const coverageOf = (
  files: ReadonlyArray<FileDiff>,
  done: ReadonlyArray<DonePart>,
  failed: ReadonlyArray<FailedPart>,
) => {
  const donePaths = new Set(done.flatMap((d) => d.part.files.map((f) => f.path)))
  const failedPaths = new Map<string, string>()
  let groupsCompleted = 0
  let reviewedLines = 0
  for (const { part, stopped, checked } of done) {
    let clipped = 0
    let reviewed = 0
    for (const [index, file] of part.files.entries()) {
      if (stopped && !checked?.has(index + 1)) {
        failedPaths.set(
          file.path,
          checked && stopped !== 'invalid-output'
            ? 'more context needed after the planned tool rounds'
            : `investigation stopped at ${STOP_TEXT[stopped]}`,
        )
        continue
      }
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.kind === 'context') {
            continue
          }
          if (line.clipped) {
            clipped++
            failedPaths.set(file.path, 'a changed line exceeded the source line limit')
          } else {
            reviewed++
          }
        }
      }
    }
    reviewedLines += reviewed
    if (!stopped && !clipped) {
      groupsCompleted++
    }
  }
  for (const f of failed) {
    for (const file of f.part.files) {
      if (!failedPaths.has(file.path)) {
        failedPaths.set(file.path, f.reason)
      }
    }
  }
  return {
    groupsCompleted,
    reviewedLines,
    filesCompleted: [...donePaths].filter((p) => !failedPaths.has(p)).length,
    changedLines: changedLinesOf(files),
    /** Paths with missing coverage, in the order their reason was first recorded. */
    uncovered: [...failedPaths].map(([path, reason]) => ({
      path,
      reason: `${donePaths.has(path) ? 'partially reviewed' : 'not reviewed'}: ${reason}`,
    })),
  }
}

/** Whether the review is complete, and why not as summary notes. */
export const completion = (o: {
  done: ReadonlyArray<{ stopped: ReviewStopCode | undefined }>
  failed: ReadonlyArray<{ reason: string }>
  coverage: Pick<
    ReviewCoverage,
    'groupsPlanned' | 'groupsCompleted' | 'changedLines' | 'reviewedLines'
  >
  /** Whether more than one part was planned or the change was split. */
  multi: boolean
  /** Whether no file was skipped for size limits. */
  coverageComplete: boolean
  unverified: number
}) => {
  const { done, failed, coverage, multi, coverageComplete, unverified } = o
  const planned = coverage.groupsPlanned
  const stopped = done.flatMap((d) => (d.stopped ? [d.stopped] : []))
  const complete =
    coverageComplete &&
    failed.length === 0 &&
    coverage.groupsCompleted === planned &&
    coverage.reviewedLines === coverage.changedLines &&
    unverified === 0
  const notes: Array<string> = []
  if (coverage.groupsCompleted + stopped.length < done.length) {
    notes.push('one or more changed lines were too long to review in full')
  }
  if (stopped.length > 0) {
    notes.push(
      `investigation stopped early (${[...new Set(stopped.map((s) => STOP_TEXT[s]))].join(', ')})${multi ? ` in ${stopped.length} of ${planned} parts` : ''}`,
    )
  }
  if (failed.length > 0) {
    notes.push(
      `${failed.length} of ${planned} parts of the change were not reviewed (${[...new Set(failed.map((f) => f.reason))].join('; ')})`,
    )
  }
  if (!coverageComplete) {
    notes.push('some files were not reviewed because of size limits')
  }
  if (unverified > 0) {
    notes.push(`${unverified} candidate(s) could not be verified`)
  }
  return { complete, notes }
}

/** The synthesis summary, else the part summaries, followed by any incompleteness notes. */
export const summaryOf = (
  synthesis: string | undefined,
  parts: ReadonlyArray<string>,
  notes: ReadonlyArray<string>,
) => {
  const summary = synthesis?.trim() || parts.flatMap((s) => s.trim() || []).join('\n\n')
  return [summary.slice(0, 4000), notes.length > 0 ? `Incomplete review: ${notes.join('; ')}.` : '']
    .filter(Boolean)
    .join('\n\n')
}

/** First non-empty entry per reviewed path, in order, capped at `limit` entries. */
export const walkthroughOf = (
  entries: ReadonlyArray<{ path: string; description: string }>,
  paths: ReadonlySet<string>,
  normalize: (path: string) => string,
  limit: number,
): ReviewResult['walkthrough'] => {
  const walked = new Set<string>()
  return entries
    .flatMap((w) => {
      const path = normalize(w.path)
      const description = w.description.trim().slice(0, 600)
      if (!paths.has(path) || !description || walked.has(path)) {
        return []
      }
      walked.add(path)
      return [{ path, description }]
    })
    .slice(0, limit)
}
