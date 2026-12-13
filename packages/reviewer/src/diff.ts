// Numbered inventory of the merge-base-to-head change. Paths are filtered by policy before any
// content is read; both names of a rename must be allowed. Pure parsing and rendering helpers.
import type { Change } from './git'

export interface DiffLine {
  kind: 'context' | 'add' | 'del'
  oldLine?: number
  newLine?: number
  text: string
  /** The source line was longer than the inventory shows. */
  clipped?: true
}

export interface Hunk {
  header: string
  lines: Array<DiffLine>
}

export interface FileDiff {
  path: string
  oldPath?: string
  status: Change['status']
  hunks: Array<Hunk>
  /** Head-side line numbers of added lines: the only valid finding anchors. */
  added: Set<number>
  bytes: number
}

export interface Skipped {
  path: string
  reason: string
  /** Whether skipping this file means the review is incomplete (size limits) or intentional (policy). */
  incomplete: boolean
}

// Let the planner account for normal long source lines in full. An exceptionally
// long changed line is labeled and counts as missing coverage, never a clean pass.
export const MAX_LINE = 16_000
/** Appended wherever text was shortened, so the model never mistakes a prefix for the whole line. */
export const CLIPPED = ' [... line truncated]'

/** Parse unified diff output for a single file into hunks with old/new line numbers. */
export const parsePatch = (patch: string) => {
  const hunks: Array<Hunk> = []
  let binary = false
  let current: Hunk | undefined
  let oldLine = 0
  let newLine = 0
  for (const raw of patch.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      current = { header: raw, lines: [] }
      hunks.push(current)
      continue
    }
    if (!current) {
      if (/^Binary files .* differ$/.test(raw) || raw.startsWith('GIT binary patch')) {
        binary = true
      }
      continue
    }
    const text = raw.slice(1, 1 + MAX_LINE)
    const clip = raw.length > 1 + MAX_LINE ? ({ clipped: true } as const) : null
    if (raw.startsWith('+')) {
      current.lines.push({ kind: 'add', newLine: newLine++, text, ...clip })
    } else if (raw.startsWith('-')) {
      current.lines.push({ kind: 'del', oldLine: oldLine++, text, ...clip })
    } else if (raw.startsWith(' ')) {
      current.lines.push({ kind: 'context', oldLine: oldLine++, newLine: newLine++, text, ...clip })
    }
    // "\ No newline at end of file" and trailing blanks are ignored.
  }
  return { hunks, binary }
}

export const toFileDiff = (change: Change, patch: string): FileDiff | { binary: true } => {
  const { hunks, binary } = parsePatch(patch)
  if (binary) {
    return { binary: true }
  }
  const added = new Set<number>()
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.kind === 'add' && l.newLine !== undefined) {
        added.add(l.newLine)
      }
    }
  }
  return {
    path: change.path,
    oldPath: change.oldPath,
    status: change.status,
    hunks,
    added,
    bytes: Buffer.byteLength(patch),
  }
}

/** Rendered rows of one file: the title, then hunks, each row with the head line it sits at. */
export const renderRows = (file: FileDiff, index?: number) => {
  const title = file.oldPath ? `${file.oldPath} -> ${file.path}` : file.path
  const rows: Array<{ text: string; at: number }> = [
    { text: `### ${index === undefined ? '' : `File ${index}: `}${title} (${file.status})`, at: 0 },
  ]
  if (file.hunks.length === 0) {
    rows.push({ text: '(no content changes)', at: 0 })
  }
  for (const h of file.hunks) {
    let at = Number(/\+(\d+)/.exec(h.header)?.[1] ?? 0)
    rows.push({ text: h.header, at })
    for (const l of h.lines) {
      const text = l.clipped ? `${l.text}${CLIPPED}` : l.text
      if (l.kind === 'add') {
        at = l.newLine ?? at
        rows.push({ text: `${String(l.newLine).padStart(5)} + ${text}`, at })
      } else if (l.kind === 'context') {
        at = l.newLine ?? at
        rows.push({ text: `${String(l.newLine).padStart(5)}   ${text}`, at })
      } else {
        rows.push({ text: `      - ${text}`, at })
      }
    }
  }
  return rows
}

/** Render one file's hunks with head-side line numbers on added and context lines. */
export const renderFile = (file: FileDiff, index?: number) =>
  renderRows(file, index)
    .map((r) => r.text)
    .join('\n')

export const renderInventory = (
  files: ReadonlyArray<FileDiff>,
  skipped: ReadonlyArray<Skipped>,
) => {
  const parts = files.map((f, i) => renderFile(f, i + 1))
  if (skipped.length > 0) {
    parts.push(
      [
        '### Not included (not visible to you; make no claims about their contents)',
        ...skipped.map((s) => `- ${s.path}: ${s.reason}`),
      ].join('\n'),
    )
  }
  return parts.join('\n\n')
}

/** Mode-based skip reasons: only regular files are reviewed. */
export const modeSkipReason = (change: Change) => {
  const mode = change.status === 'deleted' ? change.oldMode : change.newMode
  if (mode === '120000') {
    return 'symbolic link'
  }
  if (mode === '160000') {
    return 'submodule'
  }
  if (mode !== '100644' && mode !== '100755') {
    return `non-regular entry (mode ${mode})`
  }
  if (change.status === 'type-changed' || change.status === 'unknown') {
    return `unsupported change type`
  }
  return undefined
}
