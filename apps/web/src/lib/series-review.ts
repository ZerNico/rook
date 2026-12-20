import type { Finding, Review } from '@rook/core'
import { sameRevision } from './series'
import { parseDiff } from './diff'
import type { DiffFile, DiffHunk, DiffLine } from './diff'
import { findingKey, isActive, sortFindings } from './review'

interface FileState {
  file: DiffFile
  oldEnd: number
  newEnd: number
}

// A continuation may contain a suffix of an earlier patch, including overlapping
// context. Work in Git coordinates: a deletion owns an old line, an addition a
// new line. Comparing text would collapse distinct edits with identical text.
function append(state: FileState, hunk: DiffHunk): number {
  const first = hunk.lines.findIndex(
    (l) =>
      (l.oldNo === undefined || l.oldNo > state.oldEnd) &&
      (l.newNo === undefined || l.newNo > state.newEnd),
  )
  if (first < 0) {
    return 0
  }
  const lines = first === 0 ? hunk.lines : hunk.lines.slice(first)
  const file = state.file
  let changes = 0
  for (const l of lines) {
    if (l.oldNo !== undefined) {
      state.oldEnd = l.oldNo
    }
    if (l.newNo !== undefined) {
      state.newEnd = l.newNo
    }
    if (l.kind === 'add') {
      file.additions++
      changes++
    }
    if (l.kind === 'del') {
      file.deletions++
      changes++
    }
  }
  if (changes > 0 || !file.hunks.length) {
    file.hunks.push(first === 0 ? hunk : { header: trimHeader(hunk.header, lines), lines })
  }
  return changes
}

function trimHeader(header: string, lines: Array<DiffLine>) {
  // When a suffix starts mid-hunk, keep the original end and recompute each
  // start, including Git's special position for a zero-length side.
  const span = (start: string, count: string | undefined, side: 'oldNo' | 'newNo') => {
    const length = lines.filter((l) => l[side] !== undefined).length
    const end = Number(start) + Math.max(0, Number(count ?? 1) - 1)
    return `${end - Math.max(0, length - 1)},${length}`
  }
  return header.replace(
    /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/,
    (
      _match: string,
      old: string,
      removed: string | undefined,
      next: string,
      added: string | undefined,
    ) => {
      return `@@ -${span(old, removed, 'oldNo')} +${span(next, added, 'newNo')} @@`
    },
  )
}

const incomplete = () =>
  new Error(
    'The saved passes do not account for the full review. You can still inspect each pass separately.',
  )

/** A continuation is one review in the reader, even while work is pending.
 * Captured lines may outnumber credited lines. Only claim an exact denominator
 * for a complete first capture or a reconciled, completed ledger.
 * A read-only presentation of a series. Never changes a pass's
 * result or publication plan. Load older metadata from the inbox when possible;
 * pull full patches oldest first and stop as soon as the ledger is satisfied. */
export async function assembleSeries(
  last: Review,
  cached: (id: string) => Review | undefined,
  load: (id: string) => Promise<Review>,
) {
  const ledger = last.series
  const complete = last.phase === 'completed'
  const active = isActive(last.phase)
  if (
    !ledger?.previousId ||
    (!complete && !active && last.phase !== 'incomplete') ||
    (!active && !last.result) ||
    (complete && (!last.result?.complete || ledger.completedFiles !== ledger.totalFiles))
  ) {
    throw incomplete()
  }
  const chain = [last]
  const ids = new Set([last.id])
  let current = last
  while (current.series?.previousId) {
    const id = current.series.previousId
    if (ids.has(id)) {
      throw incomplete()
    }
    ids.add(id)
    const known = cached(id)
    const parent =
      known?.phase === 'incomplete' && known.series && known.result ? known : await load(id)
    if (
      parent.id !== id ||
      !sameRevision(parent, last) ||
      parent.phase !== 'incomplete' ||
      !parent.series ||
      parent.series.pass + 1 !== current.series.pass ||
      !parent.result
    ) {
      throw incomplete()
    }
    chain.push(parent)
    current = parent
  }
  if (chain.length !== ledger.pass) {
    throw incomplete()
  }
  chain.reverse()
  const findings = new Map<string, Finding>()
  let reported = 0
  const files = new Map<string, FileState>()
  let lines = 0
  let fullCapture = false
  for (const pass of chain) {
    for (const finding of pass.result?.findings ?? []) {
      reported++
      findings.set(findingKey(finding), finding)
    }
    if (
      fullCapture ||
      (complete && files.size === ledger.totalFiles && lines === ledger.reviewedLines)
    ) {
      continue
    }
    // No context is attached to the newly queued pass yet. The parent still
    // supplies its diff and findings while the worker prepares the next one.
    if (
      pass.series?.previousId &&
      pass.result?.coverage?.filesPlanned === 0 &&
      pass.result.coverage.changedLines === 0
    ) {
      continue
    }
    if (pass === last && active && !pass.diff) {
      continue
    }
    const detail = pass.diff === undefined ? await load(pass.id) : pass
    if (detail.id !== pass.id || !sameRevision(detail, last) || !detail.diff) {
      throw incomplete()
    }
    for (const file of parseDiff(detail.diff)) {
      let state = files.get(file.path)
      if (!state) {
        state = { file: { ...file, hunks: [], additions: 0, deletions: 0 }, oldEnd: 0, newEnd: 0 }
        files.set(file.path, state)
      }
      for (const hunk of file.hunks) {
        lines += append(state, hunk)
      }
    }
    const result = detail.result
    fullCapture =
      pass.series?.pass === 1 &&
      files.size === ledger.totalFiles &&
      result?.coverage?.filesPlanned === files.size &&
      result.coverage.changedLines === lines &&
      result.diagnostics !== undefined &&
      !result.diagnostics.stops.some((s) => s.code === 'coverage')
  }
  if (
    files.size > ledger.totalFiles ||
    files.size < ledger.completedFiles ||
    lines < ledger.reviewedLines ||
    (complete && (files.size !== ledger.totalFiles || lines !== ledger.reviewedLines)) ||
    reported !== ledger.priorFindings + (last.result?.findings.length ?? 0)
  ) {
    throw incomplete()
  }
  return {
    totalLines: complete || fullCapture ? lines : undefined,
    files: Array.from(files.values(), (s) => s.file),
    findings: sortFindings([...findings.values()]),
  }
}
