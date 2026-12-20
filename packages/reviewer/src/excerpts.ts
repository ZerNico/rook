// Excerpts come from the filtered snapshot, never the investigator's description.
import { Effect } from 'effect'
import { exclusionReason } from './policy'
import type { Reader, Revision, Snapshot } from './snapshot'

// A path containing spaces must be backtick quoted, either alone or with the
// line number. Never interpret ordinary prose before a location as a path.
const LOCATION =
  /^(?:`([^`:\r\n]+)`?|([^\s:`]+)):(\d+)(?:[-–—](\d+))?(@base|@head)?`?(?=$|[\s:.,;()*\]"'”’]|[-–—](?=\s))/

export const isLocated = (entry: string) => LOCATION.test(entry.trim())

export interface Location {
  path: string
  rev: Revision
  start: number
  end: number
}

export const parseLocation = (reader: Reader, entry: string): Location | undefined => {
  const location = citedLocation(entry)
  return location && { ...location, path: reader.normalize(location.path) }
}

export const citedLocation = (entry: string): Location | undefined => {
  const m = LOCATION.exec(entry.trim())
  if (!m) {
    return undefined
  }
  const [, quoted, bare = '', start = '0', end, rev] = m
  return {
    path: quoted ?? bare,
    rev: rev === '@base' ? 'base' : 'head',
    start: Number(start),
    end: Number(end ?? start),
  }
}

const CONTEXT_LINES = 2
const ANCHOR_CONTEXT = 4
const MAX_LINES = 40
const MAX_LINE_CHARS = 400

export interface Excerpts {
  text: string
  /** Every cited range and the anchor were shown in full. */
  complete: boolean
}

interface Range extends Location {
  lines: ReadonlyArray<string>
}

// Merge all touching ranges, including two earlier ranges joined by a later
// citation. Keep the anchor first and never merge across revisions.
function merge(ranges: ReadonlyArray<Range>) {
  const out: Array<Range> = []
  for (const range of ranges) {
    const next = { ...range }
    let at = out.length
    for (let i = out.length - 1; i >= 0; i--) {
      const prev = out[i]
      if (
        prev.path !== next.path ||
        prev.rev !== next.rev ||
        next.start > prev.end + 1 ||
        prev.start > next.end + 1
      ) {
        continue
      }
      next.start = Math.min(next.start, prev.start)
      next.end = Math.max(next.end, prev.end)
      out.splice(i, 1)
      at = i
    }
    out.splice(at, 0, next)
  }
  return out
}

function render({ path, rev, start, end, lines }: Range): Excerpts {
  const body = [`### ${path} @ ${rev}, lines ${start}-${end} of ${lines.length}`]
  let complete = true
  for (let n = start; n <= end; n++) {
    const raw = lines[n - 1]
    const clipped = raw.length > MAX_LINE_CHARS
    complete &&= !clipped
    body.push(
      `${String(n).padStart(5)}  ${clipped ? `${raw.slice(0, MAX_LINE_CHARS)} [line clipped]` : raw}`,
    )
  }
  return { text: body.join('\n'), complete }
}

export const excerptsFor = (
  snap: Snapshot,
  reader: Reader,
  anchor: { path: string; line: number },
  evidence: ReadonlyArray<string>,
  maxBytes: number,
) =>
  Effect.gen(function* () {
    const wanted: Array<Location> = [
      { path: reader.normalize(anchor.path), rev: 'head', start: anchor.line, end: anchor.line },
      ...evidence.flatMap((entry) => parseLocation(reader, entry) ?? []),
    ]
    const exact: Array<Range> = []
    const padded: Array<Range> = []
    let complete = true
    for (const [i, loc] of wanted.entries()) {
      if (
        !Number.isSafeInteger(loc.start) ||
        !Number.isSafeInteger(loc.end) ||
        loc.start < 1 ||
        loc.end < loc.start ||
        exclusionReason(snap.policy, loc.path) !== undefined
      ) {
        complete = false
        continue
      }
      const lines = yield* reader.lines(loc.rev, loc.path)
      if (typeof lines === 'string' || loc.start > lines.length) {
        complete = false
        continue
      }
      const end = Math.min(loc.end, loc.start + MAX_LINES - 1, lines.length)
      complete &&= end === loc.end
      exact.push({ ...loc, lines, end })
      const padding = i === 0 ? ANCHOR_CONTEXT : CONTEXT_LINES
      padded.push({
        ...loc,
        lines,
        start: Math.max(1, loc.start - padding),
        end: Math.min(lines.length, end + padding),
      })
    }
    // Drop optional context before dropping evidence. A tight verifier can
    // still decide if every cited line fits without the surrounding lines.
    const notice = '(Some evidence not shown.)'
    for (const ranges of [padded, exact]) {
      const blocks = merge(ranges).map(render)
      const text = [...blocks.map((b) => b.text), ...(complete ? [] : [notice])].join('\n\n')
      const intact = blocks.every((b) => b.complete)
      if ((intact || ranges === exact) && Buffer.byteLength(text) <= maxBytes) {
        return { text, complete: complete && intact }
      }
    }
    // A broad citation can cover the anchor and still be too large. Try the
    // anchor on its own and let later, smaller citations through. No new reads.
    const kept: Array<Range> = []
    let text = Buffer.byteLength(notice) <= maxBytes ? notice : ''
    for (const range of exact) {
      const next = [...merge([...kept, range]).map((r) => render(r).text), notice].join('\n\n')
      if (Buffer.byteLength(next) <= maxBytes) {
        kept.push(range)
        text = next
      }
    }
    return { text, complete: false } satisfies Excerpts
  })
