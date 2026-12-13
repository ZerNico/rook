// Exact source excerpts for a fresh verifier: the anchor and every checked evidence location,
// read by Rook from the filtered snapshot rather than restated by the investigator. Bounded in
// size; anything left out is stated, and `complete` tells the caller whether all of it fit.
import { Effect } from 'effect'
import { exclusionReason } from './policy'
import type { Reader, Revision, Snapshot } from './snapshot'

export const LOCATION = /^`?([^\s:`]+):(\d+)(?:-(\d+))?(@base|@head)?`?/

/** Whether an evidence entry starts with a location; only those can be checked. */
export const isLocated = (entry: string) => LOCATION.test(entry.trim())

export interface Location {
  path: string
  rev: Revision
  start: number
  end: number
}

export const parseLocation = (reader: Reader, entry: string): Location | undefined => {
  const m = LOCATION.exec(entry.trim())
  if (!m) {
    return undefined
  }
  const [, p = '', start = '0', end, rev] = m
  return {
    path: reader.normalize(p),
    rev: rev === '@base' ? 'base' : 'head',
    start: Number(start),
    end: Number(end ?? start),
  }
}

const CONTEXT_LINES = 2
const ANCHOR_CONTEXT = 4
/** Lines shown per location; a longer cited range is cut and reported as such. */
const MAX_LINES = 40
const MAX_LINE_CHARS = 400

export interface Excerpts {
  text: string
  /** Every cited range and the anchor were shown in full. */
  complete: boolean
}

/**
 * Read the anchor and the cited locations from the snapshot. Excluded or unreadable locations are
 * named but not shown; overlapping ranges of one file are merged.
 */
export const excerptsFor = (
  snap: Snapshot,
  reader: Reader,
  anchor: { path: string; line: number },
  evidence: ReadonlyArray<string>,
  maxBytes: number,
) =>
  Effect.gen(function* () {
    const wanted: Array<Location & { cut: boolean }> = [
      {
        path: reader.normalize(anchor.path),
        rev: 'head',
        start: Math.max(1, anchor.line - ANCHOR_CONTEXT),
        end: anchor.line + ANCHOR_CONTEXT,
        cut: false,
      },
    ]
    for (const entry of evidence) {
      const loc = parseLocation(reader, entry)
      if (!loc || loc.start < 1 || loc.end < loc.start) {
        continue
      }
      const cut = loc.end - loc.start + 1 > MAX_LINES
      wanted.push({
        ...loc,
        start: Math.max(1, loc.start - CONTEXT_LINES),
        end: Math.min(loc.end, loc.start + MAX_LINES - 1) + CONTEXT_LINES,
        cut,
      })
    }
    // Merge overlapping or adjacent ranges per file and revision, keeping first-seen order.
    const merged: typeof wanted = []
    for (const w of wanted) {
      const same = merged.find(
        (m) => m.path === w.path && m.rev === w.rev && w.start <= m.end + 1 && m.start <= w.end + 1,
      )
      if (same) {
        same.start = Math.min(same.start, w.start)
        same.end = Math.max(same.end, w.end)
        same.cut ||= w.cut
      } else {
        merged.push({ ...w })
      }
    }
    let complete = true
    let size = 0
    const out: Array<string> = []
    for (const [i, m] of merged.entries()) {
      if (exclusionReason(snap.policy, m.path) !== undefined) {
        complete = false
        out.push(`### ${m.path} @ ${m.rev}: not shown (excluded by policy)`)
        continue
      }
      const lines = yield* reader.lines(m.rev, m.path)
      if (typeof lines === 'string') {
        complete = false
        out.push(`### ${m.path} @ ${m.rev}: not shown (${lines})`)
        continue
      }
      const end = Math.min(m.end, lines.length)
      if (m.start > end) {
        complete = false
        continue
      }
      const body = [`### ${m.path} @ ${m.rev}, lines ${m.start}-${end} of ${lines.length}`]
      for (let n = m.start; n <= end; n++) {
        const raw = lines[n - 1] ?? ''
        const text =
          raw.length > MAX_LINE_CHARS ? `${raw.slice(0, MAX_LINE_CHARS)} [line clipped]` : raw
        complete &&= raw.length <= MAX_LINE_CHARS
        body.push(`${String(n).padStart(5)}  ${text}`)
      }
      if (m.cut) {
        complete = false
        body.push(`(cited range is longer; only the first ${MAX_LINES} lines are shown)`)
      }
      const block = body.join('\n')
      if (size + block.length > maxBytes) {
        complete = false
        out.push(`(${merged.length - i} more excerpt(s) not shown to stay within the size limit)`)
        break
      }
      out.push(block)
      size += block.length + 1
    }
    return { text: out.join('\n\n'), complete } satisfies Excerpts
  })
