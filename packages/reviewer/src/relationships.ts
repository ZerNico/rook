// Locality hints, not a resolver or an access decision. Never load a tsconfig,
// walk the working tree, execute plugins, or turn repository text into tool calls.
import { posix } from 'node:path'
import type { FileDiff } from './diff'
import { planGroups } from './planner'
import type { ReviewGroup } from './planner'

const MAX_EDGES = 4096
const script = /\.[cm]?[jt]sx?$/i
const specifier =
  /\b(?:from\s+|import\s*(?:\(\s*)?|require\s*\(\s*)["']((?:\.{1,2}|[~@$#])\/[^"'\s]{1,384})["']/g
export type ImportEdge = [number, number]

export interface Relationships {
  paths: ReadonlyArray<string>
  edges: Array<ImportEdge>
}

/** Resolve only unambiguous edges between paths in the already filtered manifest.
 * Common source-root aliases are hints only and never cross a package boundary. */
export function importLinks(
  files: ReadonlyArray<FileDiff>,
  manifest: ReadonlyArray<{ path: string }> = files,
  previous: ReadonlyArray<ImportEdge> = [],
  unresolved?: () => void,
): Relationships {
  const paths = manifest.map((f) => f.path)
  const ids = new Map(paths.map((path, i) => [path, i]))
  const stems = new Map<string, number>()
  for (const [i, path] of paths.entries()) {
    if (!script.test(path)) {
      continue
    }
    const stem = path.replace(script, '')
    stems.set(stem, stems.has(stem) ? -1 : i)
  }
  const edges: Array<ImportEdge> = []
  const seen = new Set<string>()
  function link(from: number, to: number) {
    if (
      from === to ||
      from < 0 ||
      to < 0 ||
      from >= paths.length ||
      to >= paths.length ||
      edges.length >= MAX_EDGES
    ) {
      return
    }
    const key = `${from}:${to}`
    if (seen.has(key)) {
      return
    }
    seen.add(key)
    edges.push([from, to])
  }
  // Old checkpoints may lack hints. The pass fingerprint already bound the
  // manifest and revision; still validate any persisted indexes before use.
  if (Array.isArray(previous)) {
    for (const pair of previous.slice(0, MAX_EDGES)) {
      if (
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === 'number' &&
        typeof pair[1] === 'number' &&
        Number.isSafeInteger(pair[0]) &&
        Number.isSafeInteger(pair[1])
      ) {
        link(pair[0], pair[1])
      }
    }
  }
  for (const file of files) {
    const from = ids.get(file.path)
    if (from === undefined || !script.test(file.path)) {
      continue
    }
    const dir = posix.dirname(file.path)
    const segments = file.path.split('/')
    const src = segments.lastIndexOf('src')
    const root = src < 0 ? undefined : segments.slice(0, src + 1).join('/')
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (edges.length >= MAX_EDGES) {
          return { paths, edges }
        }
        if (line.clipped || line.kind === 'del') {
          continue
        }
        for (const [, ref] of line.text.matchAll(specifier)) {
          if (!ref.startsWith('.') && !root) {
            unresolved?.()
            continue
          }
          const path = ref.startsWith('.')
            ? posix.join(dir, ref)
            : posix.join(root ?? '', ref.slice(2))
          if (
            path.startsWith('../') ||
            path.startsWith('/') ||
            (!ref.startsWith('.') && !path.startsWith(`${root}/`))
          ) {
            unresolved?.()
            continue
          }
          const stem = path.replace(script, '')
          const to = ids.get(path) ?? stems.get(stem) ?? stems.get(`${stem}/index`)
          if (to !== undefined && to >= 0) {
            link(from, to)
          } else {
            unresolved?.()
          }
        }
      }
    }
  }
  return { paths, edges }
}

/** Compare with normal path packing; do not buy better locality with extra groups.
 * One-hop neighbours keep their original order. Files and hunk slices are never cloned or omitted. */
export function planRelated(
  files: ReadonlyArray<FileDiff>,
  bytes: number,
  cap: number,
  links: Relationships,
) {
  const baseline = planGroups(files, bytes, cap)
  if (!links.edges.length || baseline.length < 2) {
    return baseline
  }
  const neighbors = new Map<string, Set<string>>()
  const connect = (a: string, b: string) => {
    const group = neighbors.get(a) ?? new Set<string>()
    group.add(b)
    neighbors.set(a, group)
  }
  for (const [i, j] of links.edges) {
    connect(links.paths[i], links.paths[j])
    connect(links.paths[j], links.paths[i])
  }
  const remaining = new Map(files.map((f) => [f.path, f]))
  if (remaining.size !== files.length) {
    return baseline
  }
  const ordered: Array<FileDiff> = []
  for (const file of files) {
    if (!remaining.delete(file.path)) {
      continue
    }
    ordered.push(file)
    for (const path of neighbors.get(file.path) ?? []) {
      const adjacent = remaining.get(path)
      if (adjacent) {
        ordered.push(adjacent)
        remaining.delete(path)
      }
    }
  }
  const candidate = planGroups(ordered, bytes, cap)
  return candidate.length <= baseline.length &&
    sharedLinks(candidate, links) > sharedLinks(baseline, links)
    ? candidate
    : baseline
}

/** Count each directed import once, even if a large file spans multiple groups. */
export function sharedLinks(groups: ReadonlyArray<ReviewGroup>, links: Relationships) {
  const byPath = new Map<string, Set<number>>()
  for (const [index, group] of groups.entries()) {
    for (const file of group.files) {
      const ids = byPath.get(file.path) ?? new Set<number>()
      ids.add(index)
      byPath.set(file.path, ids)
    }
  }
  return links.edges.filter(([i, j]) => {
    const a = byPath.get(links.paths[i])
    const b = byPath.get(links.paths[j])
    return a && b && [...a].some((id) => b.has(id))
  }).length
}

/** Highlight both consumers and dependencies outside the current group, including
 * previously finished files. All paths are quoted, and never presented as evidence. */
export function relationshipHints(
  links: Relationships,
  files: ReadonlyArray<FileDiff>,
  maxBytes: number,
) {
  const here = new Set(files.map((f) => f.path))
  const header =
    'Potential imports (untrusted hints, not evidence). Verify both callers and definitions with tools; anchor only in this part.'
  const rows: Array<string> = []
  let size = Buffer.byteLength(header)
  for (const [i, j] of links.edges) {
    const from = links.paths[i],
      to = links.paths[j]
    if (here.has(from) === here.has(to)) {
      continue
    }
    const row = `${JSON.stringify(from)} imports ${JSON.stringify(to)}`
    const cost = Buffer.byteLength(row) + 1
    if (size + cost > maxBytes) {
      continue
    }
    rows.push(row)
    size += cost
    if (rows.length === 12) {
      break
    }
  }
  return rows.length ? [header, ...rows].join('\n') : ''
}

/** Prefer useful neighbouring edges over the tail of a long directory listing.
 * Do not expand the byte envelope the scheduler already budgeted for the outline. */
export function linkedOutline(
  links: Relationships,
  files: ReadonlyArray<FileDiff>,
  outline: string,
) {
  const budget = Buffer.byteLength(outline)
  const hints = relationshipHints(links, files, Math.min(2048, Math.floor(budget / 2)))
  if (!hints) {
    return outline
  }
  const footer = '\n… (partial change list)'
  let out = hints
  let left = budget - Buffer.byteLength(hints + footer)
  for (const row of outline.split('\n')) {
    const cost = Buffer.byteLength(row) + 1
    if (cost > left) {
      break
    }
    out += '\n' + row
    left -= cost
  }
  return out + footer
}
