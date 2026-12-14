// Bounded, resumable paging of one Git patch. The patch is produced by the exact `patchFor`
// invocation and streamed: lines before the requested position are counted and discarded, the
// page is assembled, and Git is killed at the page boundary. Memory is bounded by the page size.
//
// Position is the number of already-completed CHANGED lines (additions and deletions, not context
// or metadata) in Git's own output order, which is immutable for a fixed (base, head, paths).
// A page holds the next changed lines that fit, as a valid unified diff: the file header of every
// file it touches, hunk headers rebuilt with the original line numbers whenever a hunk is cut, and
// a "\ No newline at end of file" marker always stays with its line. Context is optional padding:
// leading context for a hunk that continues from an earlier page, at most three trailing lines
// when a page is cut. Metadata-only entries (binary, mode change, pure rename) hold no changed
// lines; each is delivered, whole, by the page that contains the next changed line after it, or by
// the page that reaches the end of the patch.
import { Effect } from 'effect'
import { GitError, gitStream, patchArgs, validRef } from './git'

export interface PatchPage {
  /** Valid unified diff text for the changed lines of this page. Empty when blocked. */
  patch: string
  /** Changed lines or metadata entries remain after this page. */
  more: boolean
  /** Changed lines in this page: add this to the offset to continue. */
  changed: number
  /** Why no progress is possible. Never a complete result: `more` stays true. */
  blocked?: string
}

/** Pages are at most this large. */
export const MAX_PAGE_BYTES = 64 * 1024 * 1024
/** Git output examined for one page before giving up with a `blocked` result. */
export const MAX_SCAN_BYTES = 1024 * 1024 * 1024

// A line is kept in memory up to this size (or the page size if larger); beyond it only a head is
// kept and the line can never be part of a page.
const MIN_RETAIN = 64 * 1024
const HEAD_BYTES = 4096
// Git (-U3) puts at most six context lines between two changes.
const MAX_CTX = 6
const TRAILING_CTX = 3

interface Line {
  bytes: Buffer
  size: number
  oversize: boolean
}

type Kind = 'ctx' | 'add' | 'del'

interface Unit {
  kind: Kind
  /** The diff line, with its "\ No newline" marker when it has one. */
  bytes: Buffer
  size: number
  oversize: boolean
  /** Next old/new line numbers before this unit. */
  oldAt: number
  newAt: number
}

interface SourceFile {
  header: Array<Line>
  headerSize: number
  hunks: number
  emitted: boolean
}

interface SourceHunk {
  header: Line
  suffix: string
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  oldInit: number
  newInit: number
  oldNext: number
  newNext: number
  oldRemain: number
  newRemain: number
}

interface OpenHunk {
  src: SourceHunk
  first: Unit
  oldCount: number
  newCount: number
  bytes: number
  chunks: Array<Buffer>
}

interface Outcome {
  more: boolean
  blocked?: string
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@([\s\S]*)$/

const startsWith = (line: Line, prefix: string) =>
  line.bytes.toString('latin1', 0, prefix.length) === prefix

const malformed = (what: string) => new GitError(`Unexpected Git patch output: ${what}`)

const span = (start: number, count: number) => (count === 1 ? `${start}` : `${start},${count}`)

/** The original header when the portion is the original hunk, otherwise one rebuilt from numbers. */
const hunkHeader = (src: SourceHunk, first: Unit, oldCount: number, newCount: number) => {
  const oldStart = oldCount > 0 ? first.oldAt : first.oldAt - 1
  const newStart = newCount > 0 ? first.newAt : first.newAt - 1
  if (
    oldStart === src.oldStart &&
    oldCount === src.oldCount &&
    newStart === src.newStart &&
    newCount === src.newCount
  ) {
    return src.header.bytes
  }
  const atStart = first.oldAt === src.oldInit && first.newAt === src.newInit
  return Buffer.from(
    `@@ -${span(oldStart, oldCount)} +${span(newStart, newCount)} @@${atStart ? src.suffix : ''}\n`,
    'latin1',
  )
}

/** Splits a byte stream into lines at "\n" only, keeping at most `limit` bytes of any one line. */
const createSplitter = (limit: number, emit: (line: Line) => boolean) => {
  let parts: Array<Buffer> = []
  let size = 0
  let over = false
  const flush = () => {
    const line: Line = {
      bytes: parts.length === 1 && parts[0] ? parts[0] : Buffer.concat(parts),
      size,
      oversize: over,
    }
    parts = []
    size = 0
    over = false
    return emit(line)
  }
  const append = (piece: Buffer) => {
    size += piece.length
    if (over) {
      return
    }
    if (size > limit) {
      over = true
      parts = [Buffer.concat([...parts, piece]).subarray(0, HEAD_BYTES)]
      return
    }
    parts.push(piece)
  }
  return {
    push: (chunk: Buffer) => {
      let start = 0
      while (start < chunk.length) {
        const nl = chunk.indexOf(0x0a, start)
        const end = nl === -1 ? chunk.length : nl + 1
        append(chunk.subarray(start, end))
        start = end
        if (nl !== -1 && flush()) {
          return true
        }
      }
      return false
    },
    finish: () => (size > 0 ? flush() : false),
  }
}

const createPage = (offset: number, maxBytes: number, maxScan: number) => {
  let scanned = 0
  let changedSeen = 0
  let active = offset === 0
  let file: SourceFile | undefined
  let hunk: SourceHunk | undefined
  let pending: Unit | undefined
  let ctx: Array<Unit> = []
  // A changed line of the current source hunk has been seen, so leading context is capped.
  let continuation = false
  const parts: Array<Buffer> = []
  let partsBytes = 0
  let rollback = { length: 0, bytes: 0 }
  let open: OpenHunk | undefined
  let accepted = 0
  let outcome: Outcome | undefined

  const label = () => {
    const raw = file?.header[0]?.bytes.toString('utf8', 0, 200) ?? ''
    // oxlint-disable-next-line no-control-regex -- paths come from untrusted repositories
    return raw.replaceAll(/[\u0000-\u001f\u007f]/g, ' ').trim()
  }

  const measure = (o: Pick<OpenHunk, 'src' | 'first'> & Partial<OpenHunk>, units: Array<Unit>) => {
    let oldCount = o.oldCount ?? 0
    let newCount = o.newCount ?? 0
    let bytes = o.bytes ?? 0
    for (const u of units) {
      oldCount += u.kind === 'add' ? 0 : 1
      newCount += u.kind === 'del' ? 0 : 1
      bytes += u.size
    }
    const header = hunkHeader(o.src, o.first, oldCount, newCount)
    return { oldCount, newCount, bytes, header, total: partsBytes + header.length + bytes }
  }

  const extend = (o: OpenHunk, units: Array<Unit>, m: { oldCount: number; newCount: number }) => {
    for (const u of units) {
      o.chunks.push(u.bytes)
      o.bytes += u.size
    }
    o.oldCount = m.oldCount
    o.newCount = m.newCount
  }

  const closeOpen = (trailing: ReadonlyArray<Unit>) => {
    const o = open
    open = undefined
    if (!o) {
      return
    }
    for (const u of trailing) {
      const m = measure(o, [u])
      if (m.total > maxBytes) {
        break
      }
      extend(o, [u], m)
    }
    const header = hunkHeader(o.src, o.first, o.oldCount, o.newCount)
    parts.push(header, Buffer.concat(o.chunks))
    partsBytes += header.length + o.bytes
    rollback = { length: parts.length, bytes: partsBytes }
  }

  /** End the page before the current item. Without any progress it is a blocked result instead. */
  const cut = (message: string) => {
    if (open) {
      closeOpen(ctx.slice(0, TRAILING_CTX))
    } else {
      parts.length = rollback.length
      partsBytes = rollback.bytes
    }
    outcome = accepted > 0 ? { more: true } : { more: true, blocked: message }
    return true
  }

  const acceptChanged = (u: Unit) => {
    const f = file
    const src = hunk
    if (!f || !src) {
      throw malformed('changed line outside a hunk')
    }
    let need = 0
    if (open) {
      const units = [...ctx, u]
      const m = measure(open, units)
      if (m.total <= maxBytes) {
        extend(open, units, m)
        accepted++
        ctx = []
        return false
      }
      need = m.total - partsBytes
    } else {
      const lead = continuation ? ctx.slice(-TRAILING_CTX) : ctx
      const headerCost = f.emitted ? 0 : f.headerSize
      for (const leading of lead.length > 0 ? [lead, []] : [[]]) {
        const units = [...leading, u]
        const first = units[0] ?? u
        const m = measure({ src, first }, units)
        need = m.total - partsBytes + headerCost
        if (m.total + headerCost <= maxBytes) {
          if (!f.emitted) {
            for (const l of f.header) {
              parts.push(l.bytes)
            }
            partsBytes += f.headerSize
            f.emitted = true
          }
          open = { src, first, oldCount: 0, newCount: 0, bytes: 0, chunks: [] }
          extend(open, units, m)
          accepted++
          ctx = []
          continuation = true
          return false
        }
      }
    }
    return cut(
      `Changed line ${offset + accepted + 1} of ${label()} needs ${need} bytes with its headers, ` +
        `more than the ${maxBytes}-byte page limit`,
    )
  }

  const acceptMetadata = (f: SourceFile) => {
    if (partsBytes + f.headerSize > maxBytes) {
      return cut(
        `Metadata-only change ${label()} needs ${f.headerSize} bytes, more than the ${maxBytes}-byte page limit`,
      )
    }
    for (const l of f.header) {
      parts.push(l.bytes)
    }
    partsBytes += f.headerSize
    return false
  }

  const barrier = () => {
    closeOpen(ctx.slice(0, TRAILING_CTX))
    ctx = []
    continuation = true
  }

  const unit = (u: Unit) => {
    if (u.kind === 'ctx') {
      // Lines that cannot be held contiguously split the hunk; both halves stay valid.
      if (u.oversize || ctx.length >= MAX_CTX) {
        barrier()
      }
      if (!u.oversize) {
        ctx.push(u)
      }
      return false
    }
    changedSeen++
    if (!active) {
      ctx = []
      continuation = true
      active = changedSeen >= offset
      return false
    }
    return acceptChanged(u)
  }

  const flushPending = () => {
    const u = pending
    pending = undefined
    return u ? unit(u) : false
  }

  const endHunk = () => {
    if (hunk && (hunk.oldRemain !== 0 || hunk.newRemain !== 0)) {
      throw malformed('truncated hunk')
    }
    closeOpen(ctx)
    ctx = []
    continuation = false
    hunk = undefined
  }

  const endFile = () => {
    endHunk()
    const f = file
    file = undefined
    return f !== undefined && f.hunks === 0 && active ? acceptMetadata(f) : false
  }

  const startFile = (line: Line) => {
    if (endFile()) {
      return true
    }
    file = { header: [line], headerSize: line.size, hunks: 0, emitted: false }
    return false
  }

  const startHunk = (line: Line) => {
    if (!file) {
      throw malformed('hunk before a file header')
    }
    if (line.oversize) {
      throw malformed('hunk header too large')
    }
    endHunk()
    const m = HUNK.exec(line.bytes.toString('latin1').replace(/\n$/, ''))
    if (!m) {
      throw malformed('hunk header')
    }
    const oldStart = Number(m[1])
    const oldCount = m[2] === undefined ? 1 : Number(m[2])
    const newStart = Number(m[3])
    const newCount = m[4] === undefined ? 1 : Number(m[4])
    const oldInit = oldCount > 0 ? oldStart : oldStart + 1
    const newInit = newCount > 0 ? newStart : newStart + 1
    file.hunks++
    hunk = {
      header: line,
      suffix: m[5] ?? '',
      oldStart,
      oldCount,
      newStart,
      newCount,
      oldInit,
      newInit,
      oldNext: oldInit,
      newNext: newInit,
      oldRemain: oldCount,
      newRemain: newCount,
    }
  }

  const body = (line: Line, h: SourceHunk) => {
    const lead = line.bytes[0]
    const kind: Kind | undefined =
      lead === 0x20 ? 'ctx' : lead === 0x2b ? 'add' : lead === 0x2d ? 'del' : undefined
    if (!kind) {
      throw malformed('hunk line')
    }
    pending = {
      kind,
      bytes: line.bytes,
      size: line.size,
      oversize: line.oversize,
      oldAt: h.oldNext,
      newAt: h.newNext,
    }
    if (kind !== 'add') {
      h.oldNext++
      h.oldRemain--
    }
    if (kind !== 'del') {
      h.newNext++
      h.newRemain--
    }
    if (h.oldRemain < 0 || h.newRemain < 0) {
      throw malformed('hunk longer than its header')
    }
  }

  const feed = (line: Line) => {
    if (outcome) {
      return true
    }
    if (line.bytes[0] === 0x5c) {
      if (!pending) {
        throw malformed(String.raw`stray "\" line`)
      }
      pending.bytes = pending.oversize ? pending.bytes : Buffer.concat([pending.bytes, line.bytes])
      pending.size += line.size
      return flushPending()
    }
    if (flushPending()) {
      return true
    }
    if (hunk && (hunk.oldRemain > 0 || hunk.newRemain > 0)) {
      body(line, hunk)
      return false
    }
    if (startsWith(line, 'diff --git ')) {
      return startFile(line)
    }
    if (startsWith(line, '@@ ')) {
      startHunk(line)
      return false
    }
    if (file && file.hunks === 0) {
      file.header.push(line)
      file.headerSize += line.size
      return false
    }
    throw malformed('line outside a file header or hunk')
  }

  const splitter = createSplitter(Math.max(maxBytes, MIN_RETAIN), feed)

  return {
    push: (chunk: Buffer) => {
      if (outcome) {
        return true
      }
      scanned += chunk.length
      if (splitter.push(chunk)) {
        return true
      }
      if (scanned > maxScan) {
        return cut(
          `Scanned ${maxScan} bytes of Git output without reaching changed line ${offset + accepted + 1}`,
        )
      }
      return false
    },
    finish: () => {
      if (outcome || splitter.finish() || flushPending() || endFile()) {
        return
      }
      if (!active) {
        throw new GitError(
          `Patch offset ${offset} is beyond the ${changedSeen} changed lines of this diff`,
        )
      }
      outcome = { more: false }
    },
    result: (): PatchPage => {
      const out = outcome ?? { more: false }
      return {
        patch: out.blocked === undefined ? Buffer.concat(parts).toString('utf8') : '',
        more: out.more,
        changed: out.blocked === undefined ? accepted : 0,
        ...(out.blocked === undefined ? null : { blocked: out.blocked }),
      }
    },
  }
}

/** Number of changed lines in a patch of one or more files, as `offset` counts them. */
export const countChangedLines = (patch: string) => {
  let changed = 0
  let oldRemain = 0
  let newRemain = 0
  for (const line of patch.split('\n')) {
    if (oldRemain > 0 || newRemain > 0) {
      const lead = line[0]
      if (lead === ' ') {
        oldRemain--
        newRemain--
      } else if (lead === '-') {
        oldRemain--
        changed++
      } else if (lead === '+') {
        newRemain--
        changed++
      }
      continue
    }
    const m = HUNK.exec(line)
    if (m) {
      oldRemain = m[2] === undefined ? 1 : Number(m[2])
      newRemain = m[4] === undefined ? 1 : Number(m[4])
    }
  }
  return changed
}

const windowError = (offset: number, maxBytes: number) => {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    return new GitError(`Invalid patch offset: ${offset}`)
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_PAGE_BYTES) {
    return new GitError(`Invalid patch page size: ${maxBytes}`)
  }
  return undefined
}

/**
 * The same paging over a patch already in memory: deterministic and free of I/O, so every page
 * boundary can be checked cheaply. `chunkSize` mimics how the stream arrives.
 */
export const pagePatch = (
  patch: Buffer,
  offset: number,
  maxBytes: number,
  options: { chunkSize?: number; maxScanBytes?: number } = {},
): PatchPage => {
  const invalid = windowError(offset, maxBytes)
  if (invalid) {
    throw invalid
  }
  const page = createPage(offset, maxBytes, options.maxScanBytes ?? MAX_SCAN_BYTES)
  const step = Math.max(1, options.chunkSize ?? 64 * 1024)
  for (let at = 0; at < patch.length; at += step) {
    if (page.push(patch.subarray(at, at + step))) {
      break
    }
  }
  page.finish()
  return page.result()
}

/**
 * One page of the patch for exactly `paths` (policy-approved), starting after the first `offset`
 * changed lines and holding at most `maxBytes` bytes. `more` is true until the last changed line and
 * every metadata-only entry has been returned. When not even one more item fits, the page is empty
 * and `blocked` says why; `more` stays true so that is never mistaken for a complete result.
 */
export const readPatchPage = (
  cwd: string,
  base: string,
  head: string,
  paths: ReadonlyArray<string>,
  offset: number,
  maxBytes: number,
  options: { maxScanBytes?: number } = {},
): Effect.Effect<PatchPage, GitError> =>
  Effect.suspend(() => {
    const invalid = windowError(offset, maxBytes)
    if (invalid) {
      return Effect.fail(invalid)
    }
    if (!validRef(base) || !validRef(head)) {
      return Effect.fail(new GitError('Invalid revision for patch page'))
    }
    if (paths.some((p) => p.length === 0 || p.includes('\0'))) {
      return Effect.fail(new GitError('Invalid path for patch page'))
    }
    if (paths.length === 0) {
      // Never run an unrestricted diff: no approved paths means nothing to show.
      return offset === 0
        ? Effect.succeed({ patch: '', more: false, changed: 0 })
        : Effect.fail(new GitError(`Patch offset ${offset} is beyond the 0 changed lines`))
    }
    const page = createPage(offset, maxBytes, options.maxScanBytes ?? MAX_SCAN_BYTES)
    return gitStream(cwd, patchArgs(base, head, paths), page.push).pipe(
      Effect.flatMap(() =>
        Effect.try({
          try: () => {
            page.finish()
            return page.result()
          },
          catch: (error) =>
            error instanceof GitError ? error : new GitError('Git patch could not be paged'),
        }),
      ),
    )
  })
