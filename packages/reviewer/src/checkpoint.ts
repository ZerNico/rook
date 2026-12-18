// The server stores only offsets into an immutable change manifest. Neither
// prompts, tool history nor the model's coverage claims are replayed as inputs.
// The one piece of model text kept is the bounded, normalized title of each
// verified finding. Rook compares it and never sends it to a model.
import { createHash } from 'node:crypto'
import { normalizeTitle, similarTitles } from './assemble'
import type { DonePart } from './assemble'
import type { DiffLine, FileDiff } from './diff'
import type { ImportEdge } from './relationships'
import type { Change } from './git'
import type { Policy } from './policy'

/**
 * A verified finding already returned in this series: manifest index, head line and the
 * normalized title that names the issue. A pass keeps different issues on one line apart by
 * title, and so does the series. Checkpoints written before titles were stored hold pairs. A
 * pass then kept one issue per line, so a pair stands for every issue on its line.
 */
export type ReportedAnchor = [number, number] | [number, number, string]

/** Characters of a normalized title kept with an anchor. */
export const REPORTED_TITLE_CHARS = 120

/** Whether one of the reported anchors is this issue: same file and line, and a similar title. */
export const wasReported = (
  reported: ReadonlyArray<ReportedAnchor>,
  index: number,
  line: number,
  title: string,
) =>
  reported.some(
    ([i, l, known]) =>
      i === index && l === line && (known === undefined || similarTitles(known, title)),
  )

export interface ReviewCheckpoint {
  version: 1
  /** Optional bounded import hints between manifest indexes. Never coverage. */
  /** Largest captured inventory in this pinned series; a sizing hint, not spend. */
  inventoryTokens?: number
  links?: Array<ImportEdge>
  /** Verified findings already returned in this series. */
  reported?: Array<ReportedAnchor>
  key: string
  /** [manifest index, value]: positive = completed prefix in changed lines,
   * zero = binary, negative = run of -value completed files. */
  files: Array<[number, number]>
  completedFiles: number
  totalFiles: number
  reviewedLines: number
  canContinue: boolean
}

export const FINISHED = -1
const BINARY = -2

export interface Pass {
  key: string
  manifest: ReadonlyArray<Change>
  offsets: Map<number, number>
  more: Set<string>
  /** Largest captured inventory in this pinned series; a sizing hint, not spend. */
  inventoryTokens?: number
  links?: Array<ImportEdge>
  reported?: Array<ReportedAnchor>
  resuming: boolean
  priorLines: number
}

export function startPass(
  manifest: ReadonlyArray<Change>,
  policy: Policy,
  identity: ReadonlyArray<string>,
  resume?: ReviewCheckpoint,
): Pass {
  // Replan with the current per-pass budget. Changing the revisions, access rules,
  // provider/model, guidance or even Git's rename ordering invalidates offsets.
  const { exclusions, includes, operatorIncludes, guidance, settings, learnings } = policy
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        1,
        identity,
        exclusions,
        includes,
        operatorIncludes,
        guidance,
        settings,
        manifest,
        // Only present with learnings, so earlier checkpoints stay valid without any.
        ...(learnings?.length ? [learnings] : []),
      ]),
    )
    .digest('hex')
  const offsets = new Map<number, number>()
  if (resume) {
    if (resume.version !== 1 || resume.key !== key || !resume.canContinue) {
      throw new Error('Review revision, provider or policy changed. Start a new review instead.')
    }
    let completed = 0
    let binary = 0
    let end = 0
    for (const [index, count] of resume.files) {
      if (!Number.isSafeInteger(index) || index < end || !Number.isSafeInteger(count)) {
        throw new Error('Invalid review checkpoint. Start a new review instead.')
      }
      end = index + (count < 0 ? -count : 1)
      if (end > manifest.length) {
        throw new Error('Invalid review checkpoint. Start a new review instead.')
      }
      if (count < 0) {
        completed -= count
        for (let i = index; i < end; i++) {
          offsets.set(i, FINISHED)
        }
      } else if (count === 0) {
        binary++
        offsets.set(index, BINARY)
      } else {
        offsets.set(index, count)
      }
    }
    if (
      completed !== resume.completedFiles ||
      manifest.length - binary !== resume.totalFiles ||
      (resume.inventoryTokens !== undefined &&
        (!Number.isSafeInteger(resume.inventoryTokens) || resume.inventoryTokens < 0)) ||
      !Number.isSafeInteger(resume.reviewedLines) ||
      resume.reviewedLines < 0
    ) {
      throw new Error('Invalid review checkpoint. Start a new review instead.')
    }
  }
  const reported = resume?.reported ?? []
  if (
    !Array.isArray(reported) ||
    reported.length > 4096 ||
    reported.some(
      (pair) =>
        !Array.isArray(pair) ||
        (pair.length !== 2 && pair.length !== 3) ||
        (pair.length === 3 &&
          (typeof pair[2] !== 'string' || pair[2].length > REPORTED_TITLE_CHARS)) ||
        typeof pair[0] !== 'number' ||
        typeof pair[1] !== 'number' ||
        !Number.isSafeInteger(pair[0]) ||
        !Number.isSafeInteger(pair[1]) ||
        pair[0] < 0 ||
        pair[0] >= manifest.length ||
        pair[1] < 1,
    )
  ) {
    throw new Error('Invalid review checkpoint. Start a new review instead.')
  }
  return {
    reported,
    key,
    manifest,
    offsets,
    more: new Set(),
    inventoryTokens: resume?.inventoryTokens,
    links: resume?.links,
    resuming: Boolean(resume),
    priorLines: resume?.reviewedLines ?? 0,
  }
}

export const finished = (pass: Pass | undefined, index: number) =>
  pass?.offsets.get(index) === FINISHED

export function recordBinary(pass: Pass, index: number) {
  pass.offsets.set(index, BINARY)
}

/** Retire only a contiguous, verified prefix. A gap must not be hidden by a
 * successful later slice. The planner retains the actual immutable DiffLine
 * objects while splitting hunks, so no model-provided path or offset is trusted. */
export function checkpointOf(
  pass: Pass,
  files: ReadonlyArray<FileDiff>,
  done: ReadonlyArray<DonePart>,
  unverified: ReadonlySet<string>,
  complete: boolean,
  findings: ReadonlyArray<{ path: string; line: number; title: string }> = [],
): ReviewCheckpoint {
  const checked = new Set<DiffLine>()
  const visited = new Set<string>()
  for (const entry of done) {
    for (const [i, file] of entry.part.files.entries()) {
      if (entry.stopped && !entry.checked?.has(i + 1)) {
        continue
      }
      if (unverified.has(file.path)) {
        continue
      }
      visited.add(file.path)
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.kind !== 'context' && !line.clipped) {
            checked.add(line)
          }
        }
      }
    }
  }
  const offsets = new Map(pass.offsets)
  const indices = new Map(pass.manifest.map((change, index) => [change.path, index]))
  const reported = [...(pass.reported ?? [])]
  for (const finding of findings) {
    const index = indices.get(finding.path)
    if (
      index !== undefined &&
      reported.length < 4096 &&
      !wasReported(reported, index, finding.line, finding.title)
    ) {
      reported.push([
        index,
        finding.line,
        normalizeTitle(finding.title).slice(0, REPORTED_TITLE_CHARS),
      ])
    }
  }
  let reviewedLines = pass.priorLines
  let advanced = false
  for (const file of files) {
    const index = indices.get(file.path)
    if (index === undefined || !visited.has(file.path)) {
      continue
    }
    let count = 0
    let gap = false
    outer: for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === 'context') {
          continue
        }
        if (!checked.has(line)) {
          gap = true
          break outer
        }
        count++
      }
    }
    if (!gap && !pass.more.has(file.path)) {
      offsets.set(index, FINISHED)
    } else if (count > 0) {
      offsets.set(index, (offsets.get(index) ?? 0) + count)
    } else {
      continue
    }
    reviewedLines += count
    advanced = true
  }
  let completedFiles = 0
  let totalFiles = pass.manifest.length
  // Completed prefixes are common on large PRs. Persist a run, not one row
  // per already-reviewed file on every subsequent pass.
  const encoded: Array<[number, number]> = []
  for (let i = 0; i < pass.manifest.length; i++) {
    const count = offsets.get(i)
    if (count === undefined) {
      continue
    }
    if (count === FINISHED) {
      completedFiles++
      const prev = encoded.at(-1)
      if (prev && prev[1] < 0 && prev[0] - prev[1] === i) {
        prev[1]--
      } else {
        encoded.push([i, -1])
      }
    } else if (count === BINARY) {
      totalFiles--
      encoded.push([i, 0])
    } else {
      encoded.push([i, count])
    }
  }
  return {
    version: 1,
    key: pass.key,
    ...(pass.inventoryTokens ? { inventoryTokens: pass.inventoryTokens } : null),
    ...(pass.links?.length ? { links: pass.links } : null),
    ...(reported.length ? { reported } : null),
    files: encoded,
    completedFiles,
    totalFiles,
    reviewedLines,
    // A paid attempt that stalled must not strand earlier completed work. This
    // only enables another explicit private pass; it never schedules one.
    canContinue:
      !complete &&
      (advanced || (pass.resuming && (done.some((d) => d.stopped) || unverified.size > 0))) &&
      completedFiles < totalFiles,
  }
}
