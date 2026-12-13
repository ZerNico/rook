/** path -> (new-file line number -> added line text), RIGHT side only. */
export type DiffIndex = Map<string, Map<number, string>>

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

function unquote(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"') || path.length < 2) {
    return path
  }
  const bytes: Array<number> = []
  const body = path.slice(1, -1)
  const escapes: Record<string, number> = {
    t: 9,
    n: 10,
    r: 13,
    '"': 34,
    '\\': 92,
    a: 7,
    b: 8,
    f: 12,
    v: 11,
  }
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'))
      continue
    }
    const octal = /^[0-3][0-7]{2}/.exec(body.slice(i + 1))
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8))
      i += 3
    } else if (i + 1 < body.length && body[i + 1] in escapes) {
      bytes.push(escapes[body[i + 1]])
      i += 1
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

function newPath(line: string): string | null {
  let raw = line.slice(4)
  if (!raw.startsWith('"')) {
    raw = raw.replace(/\t.*$/, '')
  }
  const path = unquote(raw)
  if (path === '/dev/null') {
    return null
  }
  return path.startsWith('b/') ? path.slice(2) : path
}

function readHunk(lines: Array<string>, start: number, into: Map<number, string>): number {
  const header = HUNK.exec(lines[start])
  if (!header) {
    return start + 1
  }
  let oldLeft = header[1] === undefined ? 1 : Number(header[1])
  let newLeft = header[3] === undefined ? 1 : Number(header[3])
  let newLine = Number(header[2])
  let i = start + 1
  while (i < lines.length && (oldLeft > 0 || newLeft > 0)) {
    const line = lines[i]
    const tag = line.length === 0 ? ' ' : line[0]
    if (tag === ' ') {
      oldLeft--
      newLeft--
      newLine++
    } else if (tag === '+') {
      into.set(newLine, line.slice(1))
      newLeft--
      newLine++
    } else if (tag === '-') {
      oldLeft--
    } else if (tag !== '\\') {
      break // malformed hunk: stop trusting it
    }
    i++
  }
  // swallow a trailing "\ No newline at end of file"
  while (i < lines.length && lines[i].startsWith('\\')) {
    i++
  }
  return i
}

/**
 * Parse the added (right-side) lines of a `git diff` / unified diff. Hunk line counts decide
 * where a hunk ends, so added content that itself starts with `++` or `@@` cannot confuse it.
 */
export function parseUnifiedDiff(diff: string): DiffIndex {
  const index: DiffIndex = new Map()
  const lines = diff.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  let current: Map<number, string> | null = null
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.startsWith('diff ')) {
      current = null
      i++
    } else if (line.startsWith('+++ ')) {
      const path = newPath(line)
      if (path === null) {
        current = null
      } else {
        current = index.get(path) ?? new Map()
        index.set(path, current)
      }
      i++
    } else if (line.startsWith('@@ ') && current) {
      i = readHunk(lines, i, current)
    } else {
      i++
    }
  }
  return index
}

/** Parse one file's `patch` as returned by the GitHub files API (hunks only). */
export function parsePatch(patch: string): Map<number, string> {
  const added = new Map<number, string>()
  const lines = patch.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  let i = 0
  while (i < lines.length) {
    i = lines[i].startsWith('@@ ') ? readHunk(lines, i, added) : i + 1
  }
  return added
}
