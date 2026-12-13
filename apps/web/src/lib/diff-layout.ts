import { languageFor, MAX_HIGHLIGHT_LINES, tokenizeLines } from './highlight'
import type { Token } from './highlight'
import type { DiffFile, DiffHunk } from './diff'

/**
 * Deterministic layout policy for the diff view: every file, hunk header, line and anchored
 * finding of a diff as one flat sequence of items, so the whole pull request scrolls as one list
 * whether it is rendered in full or virtualized. Plain data in, plain data out; the components
 * only render the result.
 */

/** More files than this, or more rows than {@link VIRTUAL_ROW_COUNT}, renders only what is in view. */
export const VIRTUAL_FILE_COUNT = 40
export const VIRTUAL_ROW_COUNT = 1500
/** In a diff rendered in full, files longer than this start collapsed. */
export const COLLAPSE_OVER = 400
/** File navigator results rendered at once. */
export const MATCH_LIMIT = 50
/** Spaces a tab occupies; the code column uses the same `tab-size`. */
export const TAB_SIZE = 4

/** Fixed metrics the rows are styled with, in CSS pixels, so estimates match the first paint. */
export const METRICS = {
  /** One line of code: 18px line box plus 1px padding above and below. */
  line: 20,
  lineBox: 18,
  hunk: 24,
  header: 36,
  /** Space above every file header but the first. */
  fileGap: 12,
  note: 36,
  finding: 92,
  /** Width of one monospace character at the code font size (0.75rem Geist Mono ≈ 0.6em). */
  char: 7.2,
} as const

export type DiffItem =
  | { kind: 'file'; file: number }
  | { kind: 'note'; file: number; note: 'binary' | 'empty' }
  | { kind: 'hunk'; file: number; hunk: number }
  | { kind: 'line'; file: number; hunk: number; line: number }
  | { kind: 'finding'; file: number; hunk: number; line: number; finding: number }

export interface DiffLayout {
  items: ReadonlyArray<DiffItem>
  /** Index of each file's header item. */
  fileStart: ReadonlyArray<number>
}

export function countRows(file: DiffFile): number {
  let n = 0
  for (const h of file.hunks) {
    n += h.lines.length
  }
  return n
}

/** Whether a diff is too big to keep every row in the DOM. */
export function isLargeDiff(files: ReadonlyArray<DiffFile>): boolean {
  if (files.length > VIRTUAL_FILE_COUNT) {
    return true
  }
  let rows = 0
  for (const f of files) {
    rows += countRows(f)
    if (rows > VIRTUAL_ROW_COUNT) {
      return true
    }
  }
  return false
}

/** Files that start collapsed: only long files, and only when the diff is rendered in full. */
export function initiallyCollapsed(files: ReadonlyArray<DiffFile>, large: boolean): Set<number> {
  const out = new Set<number>()
  if (large) {
    return out
  }
  for (const [i, f] of files.entries()) {
    if (countRows(f) > COLLAPSE_OVER) {
      out.add(i)
    }
  }
  return out
}

/** Key for findings anchored on a new-side line of a path. */
export function anchorKey(path: string, line: number): string {
  return `${path}\u0000${line}`
}

/**
 * The flat item sequence. A collapsed file keeps only its header. `anchored` maps
 * {@link anchorKey} to the findings on that added line; each finding becomes its own item right
 * below the line, so its height is measured like any other row.
 */
export function buildLayout(
  files: ReadonlyArray<DiffFile>,
  collapsed: ReadonlySet<number>,
  anchored: ReadonlyMap<string, ReadonlyArray<unknown>>,
): DiffLayout {
  const items: Array<DiffItem> = []
  const fileStart: Array<number> = []
  for (const [file, f] of files.entries()) {
    fileStart.push(items.length)
    items.push({ kind: 'file', file })
    if (collapsed.has(file)) {
      continue
    }
    if (f.status === 'binary' || f.hunks.length === 0) {
      items.push({ kind: 'note', file, note: f.status === 'binary' ? 'binary' : 'empty' })
      continue
    }
    for (const [hunk, h] of f.hunks.entries()) {
      items.push({ kind: 'hunk', file, hunk })
      for (const [line, l] of h.lines.entries()) {
        items.push({ kind: 'line', file, hunk, line })
        if (l.kind === 'add' && l.newNo !== undefined) {
          const count = anchored.get(anchorKey(f.path, l.newNo))?.length ?? 0
          for (let finding = 0; finding < count; finding += 1) {
            items.push({ kind: 'finding', file, hunk, line, finding })
          }
        }
      }
    }
  }
  return { items, fileStart }
}

/** Stable across collapsing and re-layout, so measured heights stay with their row. */
export function itemKey(item: DiffItem): string {
  switch (item.kind) {
    case 'file':
      return `f${item.file}`
    case 'note':
      return `n${item.file}`
    case 'hunk':
      return `h${item.file}:${item.hunk}`
    case 'line':
      return `l${item.file}:${item.hunk}:${item.line}`
    case 'finding':
      return `c${item.file}:${item.hunk}:${item.line}:${item.finding}`
  }
}

/** Index of the item showing a new-side line of a file, or -1 when the layout does not show it. */
export function lineItemIndex(
  files: ReadonlyArray<DiffFile>,
  layout: DiffLayout,
  file: number,
  line: number,
): number {
  const start = layout.fileStart[file]
  if (start === undefined) {
    return -1
  }
  const end = layout.fileStart[file + 1] ?? layout.items.length
  for (let i = start; i < end; i += 1) {
    const item = layout.items[i]
    if (item.kind !== 'line') {
      continue
    }
    const l = files[file].hunks[item.hunk].lines[item.line]
    if (l.kind !== 'del' && l.newNo === line) {
      return i
    }
  }
  return -1
}

/** Unique within one diff even when a path appears twice (renames, repeated sections). */
export function fileKey(file: DiffFile, index: number): string {
  return `${index}:${file.oldPath ?? ''}>${file.path}`
}

export function indexByPath(files: ReadonlyArray<DiffFile>): Map<string, Array<number>> {
  const m = new Map<string, Array<number>>()
  for (const [i, f] of files.entries()) {
    const list = m.get(f.path)
    if (list) {
      list.push(i)
    } else {
      m.set(f.path, [i])
    }
  }
  return m
}

function hasLine(file: DiffFile, line: number): boolean {
  for (const h of file.hunks) {
    for (const l of h.lines) {
      if (l.kind !== 'del' && l.newNo === line) {
        return true
      }
    }
  }
  return false
}

/**
 * The file a path (and optionally a new-side line) points at, or -1. When a path repeats, the
 * first file that shows the line wins, else the first file with that path.
 */
export function resolveFileIndex(
  files: ReadonlyArray<DiffFile>,
  byPath: ReadonlyMap<string, ReadonlyArray<number>>,
  path: string,
  line?: number,
): number {
  const candidates = byPath.get(path)
  if (!candidates?.length) {
    return -1
  }
  if (line !== undefined) {
    for (const i of candidates) {
      if (hasLine(files[i], line)) {
        return i
      }
    }
  }
  return candidates[0]
}

/** Columns a line occupies, with tabs at their full width. */
export function displayWidth(text: string): number {
  let tabs = 0
  for (let i = text.indexOf('\t'); i >= 0; i = text.indexOf('\t', i + 1)) {
    tabs += 1
  }
  return text.length + tabs * (TAB_SIZE - 1)
}

export interface DiffMetrics {
  /** Widest line of the diff, in columns; sets the width of the horizontally scrolled code. */
  maxColumns: number
  /** Digits in the largest line number, at least 3, so gutters align across every file. */
  digits: number
}

/** Measured once per diff, so the gutter and the code width never jump while scrolling. */
export function diffMetrics(files: ReadonlyArray<DiffFile>): DiffMetrics {
  let maxColumns = 0
  let maxNo = 0
  for (const f of files) {
    for (const h of f.hunks) {
      for (const l of h.lines) {
        maxColumns = Math.max(maxColumns, displayWidth(l.text))
        maxNo = Math.max(maxNo, l.oldNo ?? 0, l.newNo ?? 0)
      }
    }
  }
  return { maxColumns, digits: Math.max(3, String(maxNo).length) }
}

/** Gutter width in pixels: one or two line-number columns plus the +/− column. */
export function gutterWidth(digits: number, bothSides: boolean): number {
  const number = digits * METRICS.char + 12
  return Math.ceil((bothSides ? 2 : 1) * number + 16)
}

/**
 * Expected height of an item before it is measured. Wrapped lines are estimated from their width
 * against the columns that fit, so long files keep a stable scrollbar.
 */
export function estimateItemSize(
  files: ReadonlyArray<DiffFile>,
  item: DiffItem,
  wrapColumns: number | undefined,
): number {
  switch (item.kind) {
    case 'file':
      return METRICS.header + (item.file > 0 ? METRICS.fileGap : 0)
    case 'note':
      return METRICS.note
    case 'hunk':
      return METRICS.hunk
    case 'finding':
      return METRICS.finding
    case 'line': {
      if (!wrapColumns) {
        return METRICS.line
      }
      const text = files[item.file].hunks[item.hunk].lines[item.line].text
      const rows = Math.max(1, Math.ceil(displayWidth(text) / wrapColumns))
      return METRICS.line + (rows - 1) * METRICS.lineBox
    }
  }
}

const tokenCache = new WeakMap<DiffHunk, ReadonlyArray<ReadonlyArray<Token>> | null>()
const rowCount = new WeakMap<DiffFile, number>()

/**
 * Syntax tokens for one hunk, as `[line]`, computed the first time any of its lines is drawn and
 * kept with the hunk. The new side (context + added) and the old side (deleted) are separate
 * streams so a block comment opened on one side does not bleed into the other. `undefined` means
 * plain text: an unknown language or a file too long to tokenize.
 */
export function hunkTokens(
  file: DiffFile,
  hunk: number,
): ReadonlyArray<ReadonlyArray<Token>> | undefined {
  const h = file.hunks[hunk]
  const cached = tokenCache.get(h)
  if (cached !== undefined) {
    return cached ?? undefined
  }
  let total = rowCount.get(file)
  if (total === undefined) {
    total = countRows(file)
    rowCount.set(file, total)
  }
  const language = total > MAX_HIGHLIGHT_LINES ? undefined : languageFor(file.path)
  if (!language) {
    tokenCache.set(h, null)
    return undefined
  }
  const next = tokenizeLines(
    h.lines.filter((l) => l.kind !== 'del').map((l) => l.text),
    language,
  )
  const prev = tokenizeLines(
    h.lines.filter((l) => l.kind === 'del').map((l) => l.text),
    language,
  )
  let n = 0
  let p = 0
  const out = h.lines.map((l) => (l.kind === 'del' ? prev[p++] : next[n++]))
  tokenCache.set(h, out)
  return out
}

export interface FileSearchEntry {
  haystack: string
  name: string
}

/** Lower-cased search text per file, built once per diff so each keystroke only compares. */
export function buildFileSearch(files: ReadonlyArray<DiffFile>): Array<FileSearchEntry> {
  return files.map((f) => ({
    haystack: `${f.path}\n${f.oldPath ?? ''}`.toLowerCase(),
    name: f.path.slice(f.path.lastIndexOf('/') + 1).toLowerCase(),
  }))
}

/**
 * File indexes matching every whitespace-separated term of the query (case-insensitive, anywhere
 * in the path or the old path of a rename). Files whose name matches come first; otherwise
 * diff order is kept. `total` counts every match, `indexes` only the first `limit`.
 */
export function matchFiles(
  search: ReadonlyArray<FileSearchEntry>,
  query: string,
  limit = MATCH_LIMIT,
): { indexes: Array<number>; total: number } {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  const byName: Array<number> = []
  const byPath: Array<number> = []
  for (const [i, entry] of search.entries()) {
    if (!terms.every((t) => entry.haystack.includes(t))) {
      continue
    }
    if (terms.length > 0 && terms.every((t) => entry.name.includes(t))) {
      byName.push(i)
    } else {
      byPath.push(i)
    }
  }
  const all = byName.concat(byPath)
  return { indexes: all.slice(0, limit), total: all.length }
}

/**
 * The finding to step to: the neighbour of the current finding, wrapping around. Without one
 * (after moving by file, or before any navigation) it is the first finding at or after the file
 * in view, or the last one before it going back, so `]` continues from where the reader is
 * rather than from the top of the diff.
 */
export function nextAnchor(
  anchorFiles: ReadonlyArray<number>,
  current: number,
  currentFile: number,
  delta: 1 | -1,
): number {
  const n = anchorFiles.length
  if (n === 0) {
    return -1
  }
  if (current >= 0) {
    return (current + delta + n) % n
  }
  if (delta === 1) {
    const i = anchorFiles.findIndex((f) => f >= currentFile)
    return i >= 0 ? i : 0
  }
  const i = anchorFiles.findLastIndex((f) => f < currentFile)
  return i >= 0 ? i : n - 1
}
