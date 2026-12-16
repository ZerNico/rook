// Grouped release notes for the high-level summary. Plain, deterministic TS: the model only
// supplies a kind and one line per note, Rook decides order, grouping, limits and Markdown.

/** Note kinds in the order their groups are shown. */
export const NOTE_KINDS = ['feature', 'fix', 'refactor', 'docs', 'tests', 'chore'] as const
export type NoteKind = (typeof NOTE_KINDS)[number]

export interface ReleaseNote {
  readonly kind: NoteKind
  readonly text: string
}

export const NOTE_GROUPS: Readonly<Record<NoteKind, string>> = {
  feature: 'New Features',
  fix: 'Bug Fixes',
  refactor: 'Refactor',
  docs: 'Documentation',
  tests: 'Tests',
  chore: 'Chores',
}

/** Bullets in the whole summary, and per group. */
export const MAX_NOTES = 12
export const MAX_NOTES_PER_GROUP = 5
const MAX_NOTE_CHARS = 200

const isKind = (kind: string): kind is NoteKind =>
  (NOTE_KINDS as ReadonlyArray<string>).includes(kind)

/**
 * One plain line: no list marker or line break, a capital first letter and a final period.
 * Empty when nothing is left. Escaping for a renderer stays the caller's job.
 */
export function noteText(raw: string): string {
  let text = raw
    .replaceAll(/\s+/g, ' ')
    .trim()
    .replace(/^(?:[-*+•]|\d{1,3}[.)])\s+/, '')
    .trim()
  if (text === '') {
    return ''
  }
  const chars = Array.from(text)
  if (chars.length > MAX_NOTE_CHARS) {
    text = `${chars
      .slice(0, MAX_NOTE_CHARS - 1)
      .join('')
      .trimEnd()}…`
  }
  text = `${text[0].toUpperCase()}${text.slice(1)}`
  return /[.!?…]$/.test(text) ? text : `${text}.`
}

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

/** Same words in the same order, or nearly the same set of at least three words. */
function similar(a: ReadonlyArray<string>, b: ReadonlyArray<string>) {
  if (a.join(' ') === b.join(' ')) {
    return true
  }
  const left = new Set(a)
  const right = new Set(b)
  if (left.size < 3 || right.size < 3) {
    return false
  }
  let shared = 0
  for (const word of left) {
    if (right.has(word)) {
      shared++
    }
  }
  return shared / (left.size + right.size - shared) >= 0.8
}

/**
 * Notes from the preferred source first (the cross-part synthesis), then the remaining sources
 * taken in turn so one part cannot fill every slot. Drops unknown kinds, empty and
 * near-duplicate lines, then caps per group and in total. Returned in group order.
 */
export function mergeNotes(
  preferred: ReadonlyArray<ReleaseNote>,
  rest: ReadonlyArray<ReadonlyArray<ReleaseNote>> = [],
  limits: { total?: number; perGroup?: number } = {},
): Array<ReleaseNote> {
  const total = limits.total ?? MAX_NOTES
  const perGroup = limits.perGroup ?? MAX_NOTES_PER_GROUP
  const queue: Array<ReleaseNote> = [...preferred]
  const longest = Math.max(0, ...rest.map((notes) => notes.length))
  for (let i = 0; i < longest; i++) {
    for (const notes of rest) {
      const note = notes[i]
      if (note) {
        queue.push(note)
      }
    }
  }
  const accepted: Array<ReleaseNote> = []
  const seen: Array<ReadonlyArray<string>> = []
  const counts = new Map<NoteKind, number>()
  for (const note of queue) {
    if (accepted.length >= total) {
      break
    }
    const text = isKind(note.kind) ? noteText(note.text) : ''
    const key = words(text)
    if (key.length === 0 || (counts.get(note.kind) ?? 0) >= perGroup) {
      continue
    }
    if (seen.some((other) => similar(other, key))) {
      continue
    }
    seen.push(key)
    counts.set(note.kind, (counts.get(note.kind) ?? 0) + 1)
    accepted.push({ kind: note.kind, text })
  }
  return NOTE_KINDS.flatMap((kind) => accepted.filter((note) => note.kind === kind))
}

/** `* **Group**` lines with two-space indented items, groups in fixed order, a blank line between. */
export function renderNotes(notes: ReadonlyArray<ReleaseNote>): string {
  return NOTE_KINDS.flatMap((kind) => {
    const items = notes.flatMap((note) => (note.kind === kind ? [note.text] : []))
    return items.length > 0
      ? [[`* **${NOTE_GROUPS[kind]}**`, ...items.map((text) => `  * ${text}`)].join('\n')]
      : []
  }).join('\n\n')
}

const GROUP_LINE = /^\* \*\*(.+)\*\*$/
const ITEM_LINE = /^ {2}\* (.+)$/
const KIND_OF = new Map(NOTE_KINDS.map((kind) => [NOTE_GROUPS[kind], kind]))

/**
 * The first block of grouped notes in a summary as `renderNotes` writes it, with the text before
 * and after it. Undefined for a prose summary, so older results keep rendering as before.
 */
export function parseNotes(
  summary: string,
): { notes: Array<ReleaseNote>; before: string; after: string } | undefined {
  const lines = summary.replaceAll(/\r\n?/g, '\n').split('\n')
  const start = lines.findIndex((line) => KIND_OF.has(GROUP_LINE.exec(line)?.[1] ?? ''))
  if (start < 0) {
    return undefined
  }
  const notes: Array<ReleaseNote> = []
  let kind: NoteKind | undefined
  let end = start
  for (; end < lines.length; end++) {
    const line = lines[end]
    const group = KIND_OF.get(GROUP_LINE.exec(line)?.[1] ?? '')
    const item = ITEM_LINE.exec(line)?.[1]
    if (group) {
      kind = group
    } else if (item !== undefined && kind) {
      notes.push({ kind, text: item.trim() })
    } else if (line.trim() !== '') {
      break
    }
  }
  if (notes.length === 0) {
    return undefined
  }
  return {
    notes,
    before: lines.slice(0, start).join('\n').trim(),
    after: lines.slice(end).join('\n').trim(),
  }
}
