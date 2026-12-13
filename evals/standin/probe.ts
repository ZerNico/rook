// Tool access for stand-in models. A model here has no side channel: everything it knows about the
// repository comes back as the text results of Rook's own tools (searchCode, readFile). The probe
// replays the conversation: a call that was already answered returns its result; any other call is
// queued and returns undefined, and the stand-in asks for the queued calls in its next turn.
import { textOf } from '../scripted-provider'
import type { ChatMessage, Json } from '../scripted-provider'

export interface ToolCall {
  name: string
  arguments: Record<string, Json>
}

export interface ToolExchange {
  name: string
  args: Record<string, Json>
  result: string
}

// JSON.parse output is JSON by construction, so an object check is enough.
const isRecord = (value: unknown): value is Record<string, Json> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const parseArgs = (text: string): Record<string, Json> => {
  const value: unknown = JSON.parse(text || '{}')
  return isRecord(value) ? value : {}
}

/** Pair each assistant tool call with the tool message that answered it. */
export const exchanges = (messages: Array<ChatMessage>): Array<ToolExchange> => {
  const calls = new Map<string, { name: string; args: Record<string, Json> }>()
  const out: Array<ToolExchange> = []
  for (const m of messages) {
    if (m.role === 'assistant') {
      for (const c of m.tool_calls ?? []) {
        calls.set(c.id, { name: c.function.name, args: parseArgs(c.function.arguments) })
      }
    }
    if (m.role === 'tool' && m.tool_call_id) {
      const call = calls.get(m.tool_call_id)
      if (call) {
        out.push({ ...call, result: textOf(m) })
      }
    }
  }
  return out
}

const keyOf = (name: string, args: Record<string, Json>) =>
  `${name}\0${JSON.stringify(Object.entries(args).toSorted(([a], [b]) => a.localeCompare(b)))}`

export class Probe {
  readonly pending: Array<ToolCall> = []
  private readonly answered = new Map<string, string>()

  constructor(done: Array<ToolExchange>) {
    for (const e of done) {
      this.answered.set(keyOf(e.name, e.args), e.result)
    }
  }

  /** The result of an earlier identical call, or undefined after queueing the call. */
  ask(name: string, args: Record<string, Json>): string | undefined {
    const key = keyOf(name, args)
    const result = this.answered.get(key)
    if (result !== undefined) {
      return result
    }
    if (!this.pending.some((p) => keyOf(p.name, p.arguments) === key)) {
      this.pending.push({ name, arguments: args })
    }
    return undefined
  }
}

export interface Hit {
  path: string
  line: number
  text: string
}

/** searchCode results. undefined while the search is outstanding; empty when nothing matched. */
export const search = (probe: Probe, literal: string): Array<Hit> | undefined => {
  const result = probe.ask('searchCode', { literal })
  if (result === undefined) {
    return undefined
  }
  const hits: Array<Hit> = []
  for (const row of result.split('\n')) {
    const m = /^(.+?):(\d+): (.*)$/.exec(row)
    if (m) {
      hits.push({ path: m[1] ?? '', line: Number(m[2]), text: m[3] ?? '' })
    }
  }
  return hits
}

/** readFile results as line number -> text, or undefined while outstanding. */
export const read = (
  probe: Probe,
  path: string,
  startLine: number,
  endLine: number,
): Map<number, string> | undefined => {
  const result = probe.ask('readFile', {
    path,
    revision: 'head',
    startLine: Math.max(1, startLine),
    endLine,
  })
  if (result === undefined) {
    return undefined
  }
  const lines = new Map<number, string>()
  for (const row of result.split('\n').slice(1)) {
    const m = /^\s*(\d+) {2}(.*)$/.exec(row)
    if (m) {
      lines.set(Number(m[1]), m[2] ?? '')
    }
  }
  return lines
}

export interface FunctionInfo {
  name: string
  params: Array<string>
  line: number
}

const SIGNATURE =
  /\bfunction\*?\s+(\w+)\s*(?:<[^>(]*>)?\s*\(([^)]*)\)|\b(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*(?::[^=]+)?=>/

/** Split on commas that are not nested in brackets or quotes (and angle brackets if asked). */
export const splitTopLevel = (text: string, angle = false) => {
  const parts: Array<string> = []
  let depth = 0
  let quote = ''
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? ''
    if (quote) {
      if (ch === '\\') {
        i++
      } else if (ch === quote) {
        quote = ''
      }
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
    } else if ('([{'.includes(ch) || (angle && ch === '<')) {
      depth++
    } else if (')]}'.includes(ch) || (angle && ch === '>' && text[i - 1] !== '=')) {
      depth--
    } else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i).trim())
      start = i + 1
    }
  }
  const last = text.slice(start).trim()
  if (last) {
    parts.push(last)
  }
  return parts
}

/** The function that contains `line`, found by reading the lines above it. null: none found. */
export const enclosingFunction = (
  probe: Probe,
  path: string,
  line: number,
): FunctionInfo | null | undefined => {
  const window = read(probe, path, line - 40, line)
  if (window === undefined) {
    return undefined
  }
  for (const [n, text] of [...window].toSorted(([a], [b]) => b - a)) {
    const m = SIGNATURE.exec(text)
    if (m) {
      const params = splitTopLevel(m[2] ?? m[4] ?? '', true).map(
        (p) => /^\s*(?:\.\.\.)?(\w+)/.exec(p)?.[1] ?? '',
      )
      return { name: m[1] ?? m[3] ?? '', params, line: n }
    }
  }
  return null
}

/** Arguments of the first call to `name(` on a line, or undefined when it is not called there. */
export const callArguments = (text: string, name: string): Array<string> | undefined => {
  const at = new RegExp(`(?<![\\w$])${name}\\(`).exec(text)
  if (!at) {
    return undefined
  }
  const from = at.index + at[0].length
  let depth = 1
  let quote = ''
  for (let i = from; i < text.length; i++) {
    const ch = text[i] ?? ''
    if (quote) {
      if (ch === '\\') {
        i++
      } else if (ch === quote) {
        quote = ''
      }
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
    } else if ('([{'.includes(ch)) {
      depth++
    } else if (')]}'.includes(ch)) {
      depth--
      if (depth === 0) {
        return splitTopLevel(text.slice(from, i))
      }
    }
  }
  return splitTopLevel(text.slice(from))
}

/** Whether a search hit is a declaration or import of `name` rather than a call. */
export const isDeclaration = (text: string, name: string) =>
  new RegExp(`\\bfunction\\*?\\s+${name}\\b|\\b(?:const|let|var)\\s+${name}\\s*=|^import\\b`).test(
    text,
  )

/** Whether a file's imports mention the module at `path` (matching on its base name). */
export const importsModule = (lines: Map<number, string>, path: string) => {
  const base = /([^/]+?)(?:\.[a-z]+)?$/.exec(path)?.[1] ?? path
  return [...lines.values()].some((t) =>
    new RegExp(`\\bfrom\\s+['"][^'"]*/${base}(?:\\.[a-z]+)?['"]`).test(t),
  )
}
