import { parseNotes, renderNotes } from '@rook/core'

/**
 * Helpers that turn untrusted text (model output, PR titles, file paths) into Markdown that
 * cannot ping people, link out, embed media, forge Rook's own markers or inject HTML.
 *
 * Approach: escape everything outside inline code spans. Code spans are kept (GitHub neither
 * mentions nor autolinks inside them) but are re-emitted on one line with a safe delimiter.
 */

const ZWSP = '\u200b'

// C0/C1 controls (except \n and \t), bidi controls and zero-width characters. Matching control
// characters is the whole point of this sanitizer.
const STRIP =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g

export function clean(raw: string): string {
  return (
    String(raw)
      .replaceAll(/\r\n?/g, '\n')
      .replaceAll(STRIP, '')
      // Defuse HTML comments everywhere (including code), so text can never forge a Rook marker.
      .replaceAll('<!--', `<${ZWSP}!--`)
  )
}

export function truncate(text: string, max: number): string {
  const chars = Array.from(text)
  if (chars.length <= max) {
    return text
  }
  return `${chars
    .slice(0, Math.max(0, max - 1))
    .join('')
    .trimEnd()}…`
}

function escapePlain(segment: string): string {
  return segment
    .replaceAll('\\', String.raw`\\`)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll(/[[\]]/g, (m) => `\\${m}`)
    .replaceAll('`', '\\`')
    .replaceAll('@', `@${ZWSP}`)
    .replaceAll(/#(?=\d)/g, `#${ZWSP}`)
    .replaceAll(/\b([a-z][a-z0-9+.-]*)(:\/\/)/gi, `$1${ZWSP}$2`)
    .replaceAll(/\bwww\./gi, (m) => `www${ZWSP}.`)
}

function escapeLineStart(line: string): string {
  const text = line.trimStart()
  if (/^(?:[#+\-*=_~|]|\d{1,9}[.)])/.test(text)) {
    return `\\${text}`
  }
  return text
}

interface Run {
  start: number
  length: number
}

function backtickRuns(text: string): Array<Run> {
  const runs: Array<Run> = []
  const re = /`+/g
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    runs.push({ start: match.index, length: match[0].length })
  }
  return runs
}

function emitCode(content: string): string {
  const body = content.replaceAll(/\s+/g, ' ').trim()
  if (body === '') {
    return ''
  }
  const longest = Math.max(0, ...backtickRuns(body).map((run) => run.length))
  const fence = '`'.repeat(longest + 1)
  return longest > 0 ? `${fence} ${body} ${fence}` : `${fence}${body}${fence}`
}

/** Escaped Markdown for free text. `multiline: false` flattens line breaks (for list items). */
export function inlineText(raw: string, max: number, multiline = true): string {
  let text = truncate(clean(raw).trim(), max)
  if (!multiline) {
    text = text.replaceAll(/\s*\n\s*/g, ' ')
  }

  const runs = backtickRuns(text)
  let out = ''
  let cursor = 0
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i]
    if (open.start < cursor) {
      continue
    }
    const close = runs.find((run, j) => j > i && run.length === open.length)
    if (!close) {
      continue
    }
    out += escapePlain(text.slice(cursor, open.start))
    out += emitCode(text.slice(open.start + open.length, close.start))
    cursor = close.start + close.length
  }
  out += escapePlain(text.slice(cursor))

  return out
    .split('\n')
    .map(escapeLineStart)
    .join('\n')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trim()
}

/** One-line inline code (paths, evidence references). Empty input yields an empty string. */
export function codeSpan(raw: string, max: number): string {
  const text = truncate(clean(raw).replaceAll(/\s+/g, ' ').trim(), max)
  return emitCode(text)
}

/** A fenced block that cannot be broken out of, and never a native `suggestion` block. */
export function fenced(raw: string, max: number): string {
  const text = truncate(clean(raw).replaceAll(/\s+$/g, ''), max)
  const longest = Math.max(0, ...backtickRuns(text).map((run) => run.length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}text\n${text}\n${fence}`
}

/**
 * Escaped summary Markdown. Rook's own grouped release notes keep their list shape with every
 * item escaped as one line of free text. Anything else is escaped like other model text.
 */
export function summaryText(raw: string, max: number): string {
  const parsed = parseNotes(clean(raw))
  if (!parsed) {
    return inlineText(raw, max)
  }
  return [
    inlineText(parsed.before, max),
    renderNotes(
      parsed.notes.map((note) => ({ kind: note.kind, text: inlineText(note.text, 220, false) })),
    ),
    inlineText(parsed.after, max),
  ]
    .filter(Boolean)
    .join('\n\n')
}
