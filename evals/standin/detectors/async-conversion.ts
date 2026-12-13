// A synchronous function became async, so it now returns a Promise. A caller that still uses the
// result as a value (property access on it) without awaiting gets a Promise instead.
import { at, firstClaim, rule } from '../detector'
import type { Claim, Target } from '../detector'
import { deletedWith } from '../diff-view'
import type { DiffFile } from '../diff-view'
import { read, search } from '../probe'

interface Converted extends Target {
  fn: string
}

const find = (files: Array<DiffFile>): Array<Converted> =>
  files.flatMap((file) =>
    file.lines.flatMap((l) => {
      const fn = /\basync\s+function\s+(\w+)\s*\(/.exec(l.text)?.[1]
      if (l.kind !== 'add' || !fn || !l.line) {
        return []
      }
      const wasSync = deletedWith(file, l).some(
        (d) => new RegExp(`\\bfunction\\s+${fn}\\s*\\(`).test(d.text) && !/\basync\b/.test(d.text),
      )
      return wasSync ? [{ path: file.path, line: l.line, fn }] : []
    }),
  )

const claim = (t: Converted, evidence: Array<string>): Claim => ({
  title: `${t.fn}() is now async but a caller uses its result without await`,
  severity: 'major',
  trigger: `Any call to ${t.fn}() whose result is used as a plain value.`,
  consequence: `The caller receives a Promise, so reading its properties yields undefined and the behavior silently breaks.`,
  explanation: `${t.fn}() now returns a Promise. An unchanged caller still treats the return value as synchronous.`,
  evidence,
  suggestion: `Await the call in every caller, or keep ${t.fn}() synchronous.`,
})

/** Whether `line` calls fn without awaiting and then reads the result as a value. */
const usesWithoutAwait = (window: Map<number, string>, line: number, fn: string) => {
  const text = window.get(line) ?? ''
  const call = new RegExp(`(?<![\\w$])${fn}\\(`).exec(text)
  if (!call) {
    return false
  }
  const before = text.slice(0, call.index)
  if (/\b(await|return|void)\s+$|Promise\.\w+\(\s*$/.test(before) || /\.then\(/.test(text)) {
    return false
  }
  if (new RegExp(`${fn}\\([^)]*\\)\\.(?!then|catch|finally)`).test(text)) {
    return true
  }
  const v = new RegExp(`(?:const|let|var)\\s+(\\w+)\\s*=\\s*$`).exec(before)?.[1]
  if (!v) {
    return false
  }
  return [...window].some(
    ([n, t]) => n > line && new RegExp(`\\b${v}\\.(?!then|catch|finally)`).test(t),
  )
}

export const asyncConversion = rule<Converted>({
  id: 'async-conversion',
  find,
  naive: (t) => claim(t, [at(t.path, t.line, 'now returns a Promise')]),
  check: (t, probe) => {
    const hits = search(probe, `${t.fn}(`)
    if (hits === undefined) {
      return 'pending'
    }
    return firstClaim(
      hits
        .filter((h) => h.path !== t.path && !/\bfunction\b|^import\b/.test(h.text))
        .map((h) => {
          const window = read(probe, h.path, h.line - 1, h.line + 4)
          if (window === undefined) {
            return 'pending'
          }
          return usesWithoutAwait(window, h.line, t.fn)
            ? claim(t, [
                at(t.path, t.line, 'now returns a Promise'),
                at(h.path, h.line, 'uses the result without await'),
              ])
            : 'clear'
        }),
    )
  },
})
