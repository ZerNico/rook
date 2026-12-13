// A second, bounded look at contracts split across investigations. This is
// context only: never add its files or lines to the pass's coverage ledger.
import { Effect } from 'effect'
import { finished } from './checkpoint'
import type { FileDiff } from './diff'
import { toFileDiff } from './diff'
import { readPatchPage } from './patch-page'
import { exclusionReason } from './policy'
import type { Relationships } from './relationships'
import type { Snapshot } from './snapshot'

const MAX_FILES = 12
const MAX_PAIRS = 24
const MAX_PATCH = 64 * 1024

/** Prefer relationships crossing the pass boundary, then ones that both
 * finished earlier. Within each set, inspect widely used dependencies first. */
export function boundaryLinks(snap: Snapshot, links: Relationships) {
  const current = new Set(snap.files.map((f) => f.path))
  const references = new Map<number, number>()
  for (const [, target] of links.edges) {
    references.set(target, (references.get(target) ?? 0) + 1)
  }
  const pairs = links.edges.flatMap(([source, target]) => {
    const from = current.has(links.paths[source])
    const to = current.has(links.paths[target])
    if ((!from && !finished(snap.pass, source)) || (!to && !finished(snap.pass, target))) {
      return []
    }
    return [
      {
        source,
        target,
        priority: from !== to ? 0 : from ? 2 : 1,
        uses: references.get(target) ?? 0,
      },
    ]
  })
  return pairs.sort((a, b) => a.priority - b.priority || b.uses - a.uses)
}

/** Resolve only indexes from the current, fully validated manifest. Neither an
 * LLM response nor a path from a previous prompt can request another patch. */
function earlierDiff(snap: Snapshot, index: number) {
  return Effect.gen(function* () {
    const change = snap.pass?.manifest[index]
    if (!change || !finished(snap.pass, index)) {
      return undefined
    }
    const paths = change.oldPath ? [change.oldPath, change.path] : [change.path]
    if (paths.some((p) => exclusionReason(snap.policy, p) !== undefined)) {
      return undefined
    }
    const { maxFileDiffBytes, maxDiffBytes } = snap.policy.budget
    const page = yield* readPatchPage(
      snap.cwd,
      snap.mergeBase,
      snap.head,
      paths,
      0,
      Math.min(MAX_PATCH, maxFileDiffBytes, maxDiffBytes),
      { maxScanBytes: 1024 * 1024 },
    )
    if (!page.patch || page.blocked || page.more) {
      return undefined
    }
    const file = toFileDiff(change, page.patch)
    return 'binary' in file ? undefined : file
  }).pipe(Effect.catch(() => Effect.succeed(undefined)))
}

// Prefer contract and behavior changes to imports or unchanged context. Keep
// original coordinates and omit long lines rather than silently truncating them.
function excerpts(file: FileDiff, limit: number) {
  const rows: Array<{ text: string; priority: number; index: number }> = []
  for (const hunk of file.hunks) {
    for (const l of hunk.lines) {
      if (l.kind === 'context' || l.clipped || l.text.length > 400 || !l.text.trim()) {
        continue
      }
      const text = l.kind === 'add' ? `+${l.newLine} ${l.text}` : `-${l.oldLine} ${l.text}`
      const priority = /\b(?:return|throw|export|function|class|interface|type|async|await)\b/.test(
        l.text,
      )
        ? 0
        : 1
      rows.push({ text, priority, index: rows.length })
      if (rows.length >= 256) {
        break
      }
    }
    if (rows.length >= 256) {
      break
    }
  }
  let remaining = limit
  return rows
    .sort((a, b) => a.priority - b.priority)
    .filter((row) => {
      const size = Buffer.byteLength(row.text) + 1
      if (size > remaining) {
        return false
      }
      remaining -= size
      return true
    })
    .sort((a, b) => a.index - b.index)
    .map((row) => row.text)
    .join('\n')
}

export const contractContext = (
  snap: Snapshot,
  links: Relationships,
  pairs: ReturnType<typeof boundaryLinks>,
  maxBytes: number,
) =>
  Effect.gen(function* () {
    const files = new Map(snap.files.map((f) => [f.path, f]))
    const loaded = new Set<number>()
    const shown = new Map<string, FileDiff>()
    const rows: Array<string> = []
    let count = 0
    let remaining = maxBytes
    for (const { source, target } of pairs) {
      if (count >= MAX_PAIRS || remaining < 128) {
        break
      }
      const from = links.paths[source],
        to = links.paths[target]
      const edge = `${JSON.stringify(from)} may import ${JSON.stringify(to)}`
      if (Buffer.byteLength(edge) > remaining) {
        continue
      }
      const pending = [source, target].filter((i) => !shown.has(links.paths[i]))
      if (shown.size + pending.length > MAX_FILES) {
        continue
      }
      for (const i of pending) {
        if (files.has(links.paths[i]) || loaded.has(i) || loaded.size >= MAX_FILES) {
          continue
        }
        loaded.add(i)
        const file = yield* earlierDiff(snap, i)
        if (file) {
          files.set(file.path, file)
        }
      }
      const a = files.get(from),
        b = files.get(to)
      if (!a || !b) {
        continue
      }
      const fragments = [edge]
      for (const file of [a, b]) {
        if (shown.has(file.path)) {
          continue
        }
        const snippet = excerpts(file, Math.min(1500, Math.floor(remaining / 3)))
        if (snippet) {
          fragments.push(`File ${JSON.stringify(file.path)}\n${snippet}`)
        }
      }
      if (fragments.length !== pending.length + 1) {
        continue
      }
      const chunk = fragments.join('\n')
      const bytes = Buffer.byteLength(chunk) + 1
      if (bytes > remaining) {
        continue
      }
      remaining -= bytes
      rows.push(chunk)
      count++
      shown.set(from, a)
      shown.set(to, b)
    }
    const prior = [...shown.values()].filter((f) => !snap.files.includes(f))
    return { text: rows.join('\n'), count, prior, files: [...shown.values()] }
  })
