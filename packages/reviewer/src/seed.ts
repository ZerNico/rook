// Context Rook reads itself for an entry that a first look left open, before a second look. The
// need is model output: it only selects what to read through the same access-controlled reader
// the tools use, at the pinned snapshot. A path outside policy is never read.
import { Effect } from 'effect'
import { exclusionReason } from './policy'
import type { EntryNeed } from './prompts'
import type { Reader, Snapshot } from './snapshot'

/** Lines read for a path need. */
const PATH_LINES = 120

export type Seed =
  | { kind: 'read'; label: string; text: string }
  | { kind: 'question'; label: string }
  | { kind: 'unavailable' }

/** Reader answers that say the target is excluded, missing or unreadable. */
const UNREADABLE = /^(Not available:|Not found:|Invalid |No matches for |No files match )/

/** Fetch what one open entry said it needs, bounded to `maxBytes`. */
export const seedFor = (snap: Snapshot, reader: Reader, need: EntryNeed, maxBytes: number) =>
  Effect.gen(function* () {
    const target = need.target.trim()
    if (need.kind === 'question') {
      return { kind: 'question', label: JSON.stringify(target) } satisfies Seed
    }
    let label: string
    let text: string
    if (need.kind === 'path') {
      const path = reader.normalize(target)
      if (
        !path ||
        path.split('/').includes('..') ||
        exclusionReason(snap.policy, path) !== undefined
      ) {
        return { kind: 'unavailable' } satisfies Seed
      }
      label = `read ${JSON.stringify(path)} at head`
      text = yield* reader.readFile('head', path, 1, PATH_LINES)
    } else {
      // A caller is found by its name. Search results are already filtered by policy.
      label = `search ${JSON.stringify(target)} at head`
      text = yield* reader.search(target, undefined, 'head')
    }
    if (UNREADABLE.test(text)) {
      return { kind: 'unavailable' } satisfies Seed
    }
    const bytes = Buffer.from(text)
    return {
      kind: 'read',
      label,
      text:
        bytes.length > maxBytes
          ? `${bytes.subarray(0, maxBytes).toString('utf8')}\n... incomplete: cut to fit`
          : text,
    } satisfies Seed
  }).pipe(Effect.catch(() => Effect.succeed({ kind: 'unavailable' } satisfies Seed)))
