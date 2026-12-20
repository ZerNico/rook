// Deterministic tail of a review: which candidates go to verification, how much of the change was
// covered, whether the result is complete and how its summary and walkthrough read. Plain TS.
import { mergeNotes, parseNotes, renderNotes } from '@rook/core'
import type { Finding, ReleaseNote, ReviewCoverage, ReviewResult, ReviewStopCode } from '@rook/core'
import type { FileDiff } from './diff'
import type { Candidate } from './prompts'
import { citedLocation } from './excerpts'

/**
 * Why work stopped, as a clause that reads after "because" or on its own as a reason, e.g.
 * "Group 2 stopped early because the token budget ran out".
 */
export const STOP_TEXT: Record<ReviewStopCode, string> = {
  requests: 'the request budget ran out',
  tokens: 'the token budget ran out',
  tools: 'the tool call limit was reached',
  time: 'the time limit was reached',
  turns: 'the turn limit was reached',
  output: 'the model reply hit its length limit',
  context: 'the material did not fit the context window',
  verifications: 'the verification limit was reached',
  coverage: 'some files were over the size limits',
  provider: 'the model provider returned an error',
  'invalid-output': 'the model returned output Rook could not use',
  'budget-reserve': 'Rook kept the remaining budget for verification',
  'needs-context': 'more context was needed',
  rounds: 'the planned tool rounds were used up',
  'no-progress': 'the last tool round found no new code to read',
  'context-unavailable': 'the code it needs could not be read',
}

/** Capitalize and end with a period, so reason fragments can be listed as sentences. */
export const sentence = (text: string) => {
  const t = text.trim()
  return t === '' ? '' : `${t[0].toUpperCase()}${t.slice(1)}${/[.!?]$/.test(t) ? '' : '.'}`
}

/** "a", "a and b", "a, b and c". */
export const listOf = (items: ReadonlyArray<string>) =>
  items.length <= 2 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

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

/** Paths whose changes are mostly text, data, tests or generated output rather than logic. */
const MECHANICAL =
  /(?:^|\/)(?:docs?|tests?|__tests__|spec|fixtures?|testdata|vendor|generated)\/|\.(?:md|mdx|rst|txt|json|jsonc|lock|snap|svg|csv|ya?ml|toml|ini|xml|html?)$|(?:^|[./_-])(?:test|spec)\.[a-z]+$|(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.sum|Cargo\.lock)$/i

const supportingFile = (file: FileDiff) => MECHANICAL.test(file.path)

/** Added lines of logic in a group: non-blank added lines outside mechanical paths. */
export const newLogicLines = (files: ReadonlyArray<FileDiff>) =>
  files.reduce(
    (n, f) =>
      supportingFile(f)
        ? n
        : n +
          f.hunks.reduce(
            (m, h) => m + h.lines.filter((l) => l.kind === 'add' && l.text.trim() !== '').length,
            0,
          ),
    0,
  )

/** A group with at least this many added lines of logic plans three read rounds, not one or two. */
export const SUBSTANTIAL_LOGIC = 60

export const SEVERITY_RANK = { critical: 0, major: 1, minor: 2 } as const

/** Keep letters, marks and digits across review languages. Punctuation separates words. */
export const normalizeTitle = (t: string) =>
  t
    .normalize('NFC')
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()

const titleKey = (path: string, title: string) => `${path}\0${normalizeTitle(title)}`

const words = (title: string) =>
  new Set(
    normalizeTitle(title)
      .split(' ')
      .filter((w) => w.length > 2),
  )

/**
 * Whether two titles name the same issue: equal after normalizing, or sharing at least half of
 * their words. Two different defects on one line keep their own titles and both stay.
 */
export const similarTitles = (a: string, b: string) => {
  if (normalizeTitle(a) === normalizeTitle(b)) {
    return true
  }
  const x = words(a)
  const y = words(b)
  const shared = [...x].filter((w) => y.has(w)).length
  return shared > 0 && shared * 2 >= Math.max(x.size, y.size)
}

/** Two anchors can be the setup and use of one failure. Require separate,
 * narrow head citations to both in each report, never just a shared hunk. */
const citesPair = (c: Candidate, other: number) => {
  let here = false
  let there = false
  for (const entry of c.evidence) {
    const loc = citedLocation(entry)
    if (!loc || loc.rev !== 'head' || loc.path !== c.path || loc.end - loc.start > 8) {
      continue
    }
    const own = loc.start <= c.line && c.line <= loc.end
    const peer = loc.start <= other && other <= loc.end
    here ||= own && !peer
    there ||= peer && !own
  }
  return here && there
}

const sameSite = (a: Candidate, b: Candidate) =>
  a.path === b.path && (a.line === b.line || (citesPair(a, b.line) && citesPair(b, a.line)))

/** Match the failure as well as its anchor. Similar titles alone are not enough. */
export const sameCandidate = (a: Candidate, b: Candidate) =>
  a.trigger.trim() === b.trigger.trim() &&
  a.consequence.trim() === b.consequence.trim() &&
  sameSite(a, b) &&
  similarTitles(a.title, b.title)

/** Explanations can cover multiple conditions. Only collapse the same final
 * failure on the same line, including proposals corrected to that failure. */
export const sameFinding = (a: Finding, b: Finding) =>
  a.path === b.path &&
  a.line === b.line &&
  a.failureScenario === b.failureScenario &&
  normalizeTitle(a.title) === normalizeTitle(b.title)

/**
 * Accepted candidates in stable severity order, and rejections in pool order. Filter before deduplicating so an invalid or suppressed proposal cannot hide another. Paths are already normalized.
 */
export const selectCandidates = (
  screened: ReadonlyArray<{ candidate: Candidate; invalid: string | undefined }>,
  previous: ReadonlyArray<Pick<Finding, 'path' | 'title'>>,
  quiet: boolean,
) => {
  const rejected: ReviewResult['rejected'] = []
  const accepted: Array<Candidate> = []
  const earlier = new Set(previous.map((f) => titleKey(f.path, f.title)))
  for (const { candidate: c, invalid } of screened) {
    const key = titleKey(c.path, c.title)
    if (invalid) {
      rejected.push({ title: c.title, reason: `Set aside because ${invalid}` })
    } else if (earlier.has(key)) {
      rejected.push({ title: c.title, reason: 'Already reported in an earlier review' })
    } else if (quiet && c.severity === 'minor') {
      rejected.push({ title: c.title, reason: 'Minor issue left out by the quiet review profile' })
    } else {
      const duplicate = accepted.findIndex((a) => sameCandidate(a, c))
      if (duplicate < 0) {
        accepted.push(c)
        continue
      }
      const prior = accepted[duplicate]
      const replace = SEVERITY_RANK[c.severity] < SEVERITY_RANK[prior.severity]
      if (replace) {
        accepted[duplicate] = c
      }
      rejected.push({
        title: replace ? prior.title : c.title,
        reason: 'Duplicate of another possible issue',
      })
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
  /** What ended the conversation while entries were still open. */
  cause?: ReviewStopCode
  /** 1-based entries whose dependencies could not be read. */
  blocked?: ReadonlySet<number>
}

export interface FailedPart {
  part: PartFiles
  reason: string
  /** Raw provider or model text. Shown only in the private per-file reason. */
  detail?: string
}

/**
 * Coverage by path: a file is complete only when every part holding any of its lines finished
 * without clipping. Stopped and clipped reasons from later parts replace earlier ones; a failed
 * part's reason only fills paths without one. `files` is the unsplit snapshot, the denominator.
 * A file is "partly reviewed" only when some of its changed lines earned credit.
 */
export const coverageOf = (
  files: ReadonlyArray<FileDiff>,
  done: ReadonlyArray<DonePart>,
  failed: ReadonlyArray<FailedPart>,
) => {
  const donePaths = new Set(done.flatMap((d) => d.part.files.map((f) => f.path)))
  const failedPaths = new Map<string, string>()
  const credited = new Map<string, number>()
  let groupsCompleted = 0
  let reviewedLines = 0
  for (const { part, stopped, checked, cause, blocked } of done) {
    let clipped = 0
    let reviewed = 0
    for (const [index, file] of part.files.entries()) {
      if (stopped && !checked?.has(index + 1)) {
        failedPaths.set(
          file.path,
          !checked || stopped === 'invalid-output'
            ? `stopped early because ${STOP_TEXT[stopped]}`
            : blocked?.has(index + 1)
              ? STOP_TEXT['context-unavailable']
              : `more context was needed and ${STOP_TEXT[cause ?? 'rounds']}`,
        )
        continue
      }
      let lines = 0
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.kind === 'context') {
            continue
          }
          if (line.clipped) {
            clipped++
            failedPaths.set(file.path, 'a changed line was longer than the source line limit')
          } else {
            lines++
          }
        }
      }
      reviewed += lines
      credited.set(file.path, (credited.get(file.path) ?? 0) + lines)
    }
    reviewedLines += reviewed
    if (!stopped && !clipped) {
      groupsCompleted++
    }
  }
  for (const f of failed) {
    for (const file of f.part.files) {
      if (!failedPaths.has(file.path)) {
        failedPaths.set(file.path, f.detail ?? f.reason)
      }
    }
  }
  const changed = new Map<string, number>()
  for (const file of files) {
    changed.set(file.path, (changed.get(file.path) ?? 0) + changedLinesOf([file]))
  }
  return {
    groupsCompleted,
    reviewedLines,
    filesCompleted: [...donePaths].filter((p) => !failedPaths.has(p)).length,
    changedLines: changedLinesOf(files),
    /** Paths with missing coverage, in the order their reason was first recorded. */
    uncovered: [...failedPaths].map(([path, reason]) => {
      const lines = Math.max(0, (changed.get(path) ?? 0) - (credited.get(path) ?? 0))
      return {
        path,
        reason: `${credited.get(path) ? 'partly reviewed' : 'not reviewed'}: ${reason}`,
        ...(changed.has(path) ? { lines } : null),
      }
    }),
  }
}

/** Whether the review is complete, and why not as summary notes. */
export const completion = (o: {
  done: ReadonlyArray<{ stopped: ReviewStopCode | undefined }>
  /** `reason` is Rook's own wording. Raw provider text never goes into the summary. */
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
    notes.push('Some changed lines were too long to review in full.')
  }
  if (stopped.length > 0) {
    notes.push(
      `The review stopped early${multi ? ` in ${stopped.length} of ${plural(planned, 'group')}` : ''} because ${listOf([...new Set(stopped.map((s) => STOP_TEXT[s]))])}.`,
    )
  }
  if (failed.length > 0) {
    notes.push(
      [
        `${failed.length} of ${plural(planned, 'group')} could not be reviewed.`,
        ...new Set(failed.map((f) => sentence(f.reason))),
      ].join(' '),
    )
  }
  if (!coverageComplete) {
    notes.push('Some files were not reviewed because of size limits.')
  }
  if (unverified > 0) {
    notes.push(
      `${plural(unverified, 'possible issue')} could not be verified, so ${unverified === 1 ? 'it is' : 'they are'} not reported.`,
    )
  }
  return { complete, notes }
}

/** A summary and release notes from one conversation. Notes are absent in older answers. */
export interface SummarySource {
  summary: string
  notes?: ReadonlyArray<ReleaseNote> | undefined
}

/**
 * Grouped release notes from the synthesis first, then from every part, or the prose summary
 * (synthesis, else the parts) when there are none or `grouped` is off because trusted
 * instructions ask for their own format. Incompleteness notes always follow.
 */
export const summaryOf = (o: {
  synthesis?: SummarySource | undefined
  parts: ReadonlyArray<SummarySource>
  incomplete: ReadonlyArray<string>
  grouped: boolean
}) => {
  const { synthesis, parts, incomplete, grouped } = o
  const notes = grouped
    ? mergeNotes(
        synthesis?.notes ?? [],
        parts.map((p) => p.notes ?? []),
      )
    : []
  const summary =
    notes.length > 0
      ? renderNotes(notes)
      : (
          synthesis?.summary.trim() ||
          [...new Set(parts.map((p) => p.summary.trim()).filter(Boolean))].join('\n\n')
        ).slice(0, 4000)
  return [
    summary,
    incomplete.length > 0 ? `This review is incomplete. ${incomplete.join(' ')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * A follow-up summary: what changed since the previous review, then the earlier walkthrough
 * descriptions of files that were not reviewed again. A list gets its label on its own line.
 */
export const followUpSummary = (summary: string, carried: string) => {
  const lead =
    !summary || summary.startsWith('This review is incomplete.')
      ? summary
      : parseNotes(summary)?.before === ''
        ? `Updated areas:\n\n${summary}`
        : `Updated areas: ${summary}`
  return [lead, carried && `Also in this pull request: ${carried}`].filter(Boolean).join('\n\n')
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
