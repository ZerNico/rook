import { languageFor, MAX_HIGHLIGHT_LINES, tokenizeLines } from './highlight'
import type { Token } from './highlight'

/** Minimal unified-diff parser. Output is data only; rendering never touches raw HTML. */
export type DiffLineKind = 'add' | 'del' | 'ctx'

export interface DiffLine {
  kind: DiffLineKind
  oldNo?: number
  newNo?: number
  text: string
}

export interface DiffHunk {
  header: string
  lines: Array<DiffLine>
}

export type FileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'binary'

export interface DiffFile {
  path: string
  oldPath?: string
  status: FileStatus
  additions: number
  deletions: number
  hunks: Array<DiffHunk>
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

function stripPrefix(p: string): string {
  const unquoted = p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p
  return unquoted.replace(/^[ab]\//, '')
}

export function parseDiff(text: string | undefined): Array<DiffFile> {
  if (!text) {
    return []
  }
  const files: Array<DiffFile> = []
  let file: DiffFile | undefined
  let hunk: DiffHunk | undefined
  let oldNo = 0
  let newNo = 0
  let oldLeft = 0
  let newLeft = 0

  const start = (path: string, oldPath?: string): DiffFile => {
    const created: DiffFile = {
      path,
      oldPath,
      status: 'modified',
      additions: 0,
      deletions: 0,
      hunks: [],
    }
    files.push(created)
    file = created
    hunk = undefined
    return created
  }
  /** The file being parsed, creating one for diffs that begin without a `diff --git` line. */
  const current = (): DiffFile => file ?? start('(unknown)')

  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git (".+?"|\S+) (".+?"|\S+)$/.exec(line)
      start(stripPrefix(m?.[2] ?? line.slice(11)), m ? stripPrefix(m[1]) : undefined)
      continue
    }
    // The hunk header says exactly how many lines belong to it; whatever follows is a header.
    if (hunk && oldLeft <= 0 && newLeft <= 0 && !line.startsWith('\\')) {
      hunk = undefined
    }
    if (!hunk) {
      // File header section.
      if (line.startsWith('--- ')) {
        const p = line.slice(4).split('\t')[0]
        const f = current()
        if (p === '/dev/null') {
          f.status = 'added'
        } else if (f.path === '(unknown)') {
          f.path = stripPrefix(p)
        }
        continue
      }
      if (line.startsWith('+++ ')) {
        const p = line.slice(4).split('\t')[0]
        const f = current()
        if (p === '/dev/null') {
          f.status = 'deleted'
        } else {
          f.path = stripPrefix(p)
        }
        continue
      }
      if (file) {
        if (line.startsWith('new file mode')) {
          file.status = 'added'
        } else if (line.startsWith('deleted file mode')) {
          file.status = 'deleted'
        } else if (line.startsWith('rename from ')) {
          file.status = 'renamed'
          file.oldPath = line.slice(12)
        } else if (line.startsWith('rename to ')) {
          file.path = line.slice(10)
        } else if (line.startsWith('Binary files') || line.startsWith('GIT binary patch')) {
          file.status = 'binary'
        }
      }
    }
    const h = HUNK.exec(line)
    if (h) {
      const f = current()
      const opened: DiffHunk = { header: line, lines: [] }
      hunk = opened
      f.hunks.push(opened)
      oldNo = Number(h[1])
      oldLeft = h[2] === undefined ? 1 : Number(h[2])
      newNo = Number(h[3])
      newLeft = h[4] === undefined ? 1 : Number(h[4])
      continue
    }
    if (!hunk || !file) {
      continue
    }
    if (line.startsWith('\\')) {
      continue // "\ No newline at end of file"
    }
    if (line.startsWith('+')) {
      hunk.lines.push({ kind: 'add', newNo, text: line.slice(1) })
      newNo += 1
      newLeft -= 1
      file.additions += 1
    } else if (line.startsWith('-')) {
      hunk.lines.push({ kind: 'del', oldNo, text: line.slice(1) })
      oldNo += 1
      oldLeft -= 1
      file.deletions += 1
    } else if (line.startsWith(' ') || line === '') {
      // Some tools strip the single space from blank context lines.
      hunk.lines.push({ kind: 'ctx', oldNo, newNo, text: line.slice(1) })
      oldNo += 1
      newNo += 1
      oldLeft -= 1
      newLeft -= 1
    }
  }
  return files
}

export type AnchorState = 'added' | 'context' | 'missing'

/**
 * GitHub only accepts inline comments on lines visible in the right-hand diff, and Rook only
 * anchors to added lines. Anything else needs the summary instead.
 */
export function anchorState(files: Array<DiffFile>, path: string, line: number): AnchorState {
  const file = files.find((f) => f.path === path)
  if (!file) {
    return 'missing'
  }
  for (const h of file.hunks) {
    for (const l of h.lines) {
      if (l.newNo === line && l.kind === 'add') {
        return 'added'
      }
      if (l.newNo === line && l.kind === 'ctx') {
        return 'context'
      }
    }
  }
  return 'missing'
}

export function lineText(files: Array<DiffFile>, path: string, line: number): string | undefined {
  const file = files.find((f) => f.path === path)
  for (const h of file?.hunks ?? []) {
    for (const l of h.lines) {
      if (l.newNo === line && l.kind !== 'del') {
        return l.text
      }
    }
  }
  return undefined
}

/** Directory (with trailing slash) and file name of a repository path. */
export function splitPath(path: string): { dir: string; name: string } {
  const slash = path.lastIndexOf('/')
  return slash >= 0
    ? { dir: path.slice(0, slash + 1), name: path.slice(slash + 1) }
    : { dir: '', name: path }
}

/**
 * Syntax tokens for every line of a file, as `[hunk][line]`. The new side (context + added) and
 * the old side (deleted) are tokenized as two streams so a block comment opened on one side does
 * not bleed into the other. Hunks are fragments, so a hunk that starts inside a comment or
 * template string is coloured as code until the first delimiter; that is a known limit.
 */
export function highlightFile(file: DiffFile): Array<Array<Array<Token>>> {
  const total = file.hunks.reduce((n, h) => n + h.lines.length, 0)
  const language = total > MAX_HIGHLIGHT_LINES ? undefined : languageFor(file.path)
  return file.hunks.map((h) => {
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
    return h.lines.map((l) => (l.kind === 'del' ? prev[p++] : next[n++]))
  })
}

export interface FindingAnchor {
  key: string
  path: string
  line: number
  title: string
}

/**
 * Findings that sit on an added line of this diff, in reading order (file, then line, then the
 * order given). Findings whose anchor is missing from the diff are not navigable here.
 */
export function findingAnchors(
  files: Array<DiffFile>,
  findings: ReadonlyArray<{ path: string; line: number; title: string }>,
): Array<FindingAnchor> {
  const at = new Map<string, Array<{ title: string }>>()
  for (const f of findings) {
    const k = `${f.path}\u0000${f.line}`
    at.set(k, [...(at.get(k) ?? []), f])
  }
  const out: Array<FindingAnchor> = []
  const seen = new Set<string>()
  for (const file of files) {
    for (const h of file.hunks) {
      for (const l of h.lines) {
        if (l.kind !== 'add' || l.newNo === undefined) {
          continue
        }
        const k = `${file.path}\u0000${l.newNo}`
        if (seen.has(k)) {
          continue
        }
        seen.add(k)
        for (const [i, f] of (at.get(k) ?? []).entries()) {
          out.push({ key: `${k}\u0000${i}`, path: file.path, line: l.newNo, title: f.title })
        }
      }
    }
  }
  return out
}
