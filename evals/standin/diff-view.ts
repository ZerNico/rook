// Parse the numbered diff that Rook puts in the prompt (and returns from getDiff) into files and
// lines. This is the only view of the change a stand-in model gets besides tool results.

export interface DiffLine {
  kind: 'add' | 'context' | 'del'
  /** Head-side line number for added and context lines. */
  line?: number
  text: string
  /** Index of the hunk within the file. */
  hunk: number
}

export interface DiffFile {
  path: string
  lines: Array<DiffLine>
}

const HEADER = /^### (?:File \d+: )?(?:.* -> )?(\S+) \(/
const HUNK = /^@@ /
const ADDED = /^\s*(\d+) \+ (.*)$/
const CONTEXT = /^\s*(\d+) {3}(.*)$/
const DELETED = /^ {6}- (.*)$/

export const parseInventory = (text: string): Array<DiffFile> => {
  const files: Array<DiffFile> = []
  let current: DiffFile | undefined
  let hunk = -1
  for (const raw of text.split('\n')) {
    const header = HEADER.exec(raw)
    if (header) {
      current = { path: header[1] ?? '', lines: [] }
      files.push(current)
      hunk = -1
      continue
    }
    if (!current) {
      continue
    }
    if (HUNK.test(raw)) {
      hunk++
      continue
    }
    const added = ADDED.exec(raw)
    if (added) {
      current.lines.push({ kind: 'add', line: Number(added[1]), text: added[2] ?? '', hunk })
      continue
    }
    const deleted = DELETED.exec(raw)
    if (deleted) {
      current.lines.push({ kind: 'del', text: deleted[1] ?? '', hunk })
      continue
    }
    const context = CONTEXT.exec(raw)
    if (context) {
      current.lines.push({
        kind: 'context',
        line: Number(context[1]),
        text: context[2] ?? '',
        hunk,
      })
    }
  }
  return files
}

export const added = (file: DiffFile) => file.lines.filter((l) => l.kind === 'add')

/** Deleted lines in the same hunk as `line`. */
export const deletedWith = (file: DiffFile, line: DiffLine) =>
  file.lines.filter((l) => l.kind === 'del' && l.hunk === line.hunk)

/** Added lines in the same hunk as `line`. */
export const addedWith = (file: DiffFile, line: DiffLine) =>
  file.lines.filter((l) => l.kind === 'add' && l.hunk === line.hunk)
