// Context Rook reads itself for an entry that a first look left open, before a second look. The
// need is model output: it only selects what to read through the same access-controlled reader
// the tools use, at the pinned snapshot. A path outside policy is never read. Only an excluded
// path, or one that exists in neither revision, ends the entry without a second look. Anything
// else Rook cannot find goes to the second look without seeded code.
import { Effect } from 'effect'
import { exclusionReason } from './policy'
import type { EntryNeed } from './prompts'
import type { Reader, Revision, Snapshot } from './snapshot'

/** Lines read for a path need. */
const PATH_LINES = 120
/** Names tried for a need written in words. */
const MAX_NAMES = 3

export type Seed =
  | { kind: 'read'; label: string; text: string }
  | { kind: 'question'; label: string }
  /** Rook found nothing for it. The second look still runs, without seeded code. */
  | { kind: 'unfound'; label: string }
  /** Excluded by policy, outside the repository, or absent from both revisions. */
  | { kind: 'unavailable' }

/** A path as a model may write it: quoted, `./`-prefixed, with a line range or line anchor. */
export const pathOf = (target: string) =>
  target
    .trim()
    .replaceAll(/^[`'"]+|[`'"]+$/g, '')
    .replace(/#L\d+(?:-L?\d+)?$/, '')
    .replace(/:\d+(?:-\d+)?$/, '')
    .replace(/@(?:head|base)$/, '')
    .trim()

/**
 * Literal names to search for: the need as written, then code-like names inside a need written
 * in words ("definition of retryPolicy"), longest first. Plain English words are never searched.
 */
export const namesIn = (target: string) => {
  const literal = target.trim().replaceAll(/^[`'"]+|[`'"]+$/g, '')
  const words = [...literal.matchAll(/[A-Za-z_$][\w$.]*/g)].map(([w]) => w.replace(/\.+$/, ''))
  const code = words.filter(
    (w) => w.length >= 3 && (/[a-z][A-Z]|[_$.]|\d/.test(w) || literal.includes(`${w}(`)),
  )
  return [...new Set([literal, ...code.toSorted((a, b) => b.length - a.length)])].slice(
    0,
    MAX_NAMES + 1,
  )
}

const UNREADABLE = /^(Not available:|Not found:|Invalid |No matches for |No files match )/

const clip = (text: string, maxBytes: number) => {
  const bytes = Buffer.from(text)
  return bytes.length > maxBytes
    ? `${bytes.subarray(0, maxBytes).toString('utf8')}\n... incomplete: cut to fit`
    : text
}

/** Fetch what one open entry said it needs, bounded to `maxBytes`. */
export const seedFor = (snap: Snapshot, reader: Reader, need: EntryNeed, maxBytes: number) =>
  Effect.gen(function* () {
    const target = need.target.trim()
    const label = `${need.kind} ${JSON.stringify(target)}`
    if (need.kind === 'question') {
      return { kind: 'question', label: JSON.stringify(target) } satisfies Seed
    }
    if (need.kind === 'path') {
      const path = reader.normalize(pathOf(target))
      if (
        !path ||
        path.split('/').includes('..') ||
        exclusionReason(snap.policy, path) !== undefined
      ) {
        return { kind: 'unavailable' } satisfies Seed
      }
      for (const rev of ['head', 'base'] satisfies Array<Revision>) {
        const text = yield* reader.readFile(rev, path, 1, PATH_LINES)
        if (!UNREADABLE.test(text)) {
          return {
            kind: 'read',
            label: `read ${JSON.stringify(path)} at ${rev}`,
            text: clip(text, maxBytes),
          } satisfies Seed
        }
      }
      // A directory, or a file Rook may not show (binary, too large), is not proof of absence.
      const prefix = `${path.replace(/\/+$/, '')}/`
      for (const rev of ['head', 'base'] satisfies Array<Revision>) {
        const tree = yield* reader.tree(rev)
        if (tree.has(path) || [...tree.keys()].some((p) => p.startsWith(prefix))) {
          return { kind: 'unfound', label } satisfies Seed
        }
      }
      return { kind: 'unavailable' } satisfies Seed
    }
    // A symbol or caller is found by its name. Search results are already filtered by policy.
    for (const name of namesIn(target)) {
      const text = yield* reader.search(name, undefined, 'head')
      if (!UNREADABLE.test(text)) {
        return {
          kind: 'read',
          label: `search ${JSON.stringify(name)} at head`,
          text: clip(text, maxBytes),
        } satisfies Seed
      }
    }
    return { kind: 'unfound', label } satisfies Seed
  }).pipe(
    Effect.catch(() =>
      Effect.succeed({
        kind: 'unfound',
        label: `${need.kind} ${JSON.stringify(need.target.trim())}`,
      } satisfies Seed),
    ),
  )
