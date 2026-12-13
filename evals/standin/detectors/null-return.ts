// A function now returns null/undefined on a path that used to throw or return a value, and an
// unchanged caller dereferences the result without a guard.
import { at, firstClaim, rule } from '../detector'
import type { Claim, Target } from '../detector'
import { parseInventory } from '../diff-view'
import type { DiffFile } from '../diff-view'
import { read, search } from '../probe'
import type { Probe } from '../probe'

export interface NullReturn extends Target {
  fn: string
}

export const findNullReturns = (files: Array<DiffFile>): Array<NullReturn> => {
  const found: Array<NullReturn> = []
  for (const file of files) {
    let fn = ''
    for (const l of file.lines) {
      const def = /function\s+(\w+)\s*\(/.exec(l.text)
      if (def) {
        fn = def[1] ?? fn
      }
      if (l.kind === 'add' && /\breturn (null|undefined)\b/.test(l.text) && fn && l.line) {
        found.push({ path: file.path, line: l.line, fn })
      }
    }
  }
  return found
}

/** Added `return null|undefined` lines in the numbered diff, with the enclosing function name. */
export const nullReturns = (inventory: string) =>
  findNullReturns(parseInventory(inventory)).map(({ path, line, fn }) => ({ path, line, fn }))

/** Whether the caller at `line` dereferences the result without a null guard in the window read. */
export const unguarded = (window: Map<number, string>, line: number, fn: string) => {
  const call = window.get(line) ?? ''
  if (new RegExp(`${fn}\\([^)]*\\)\\.`).test(call)) {
    return true
  }
  const assigned = new RegExp(`(?:const|let|var)\\s+(\\w+)\\s*=\\s*${fn}\\(`).exec(call)
  if (!assigned) {
    return false
  }
  const v = assigned[1]
  const after = [...window].flatMap(([n, t]) => (n > line ? [t] : []))
  const guard = new RegExp(
    `if\\s*\\(\\s*!${v}\\b|${v}\\s*[!=]==?\\s*(null|undefined)|${v}\\?\\.|${v}\\s*\\?\\?`,
  )
  for (const t of after) {
    if (guard.test(t)) {
      return false
    }
    if (new RegExp(`\\b${v}\\.`).test(t)) {
      return true
    }
  }
  return false
}

const claim = (t: NullReturn, evidence: Array<string>): Claim => ({
  title: `${t.fn}() can now return null but a caller dereferences it`,
  severity: 'major',
  trigger: `Calling ${t.fn}() with input that has no match.`,
  consequence: `${t.fn}() returns null and the caller reads a property of null, throwing a TypeError.`,
  explanation: `This change makes ${t.fn}() return null or undefined on a miss. An unchanged caller uses the result without a check.`,
  evidence,
  suggestion: `Handle the empty result in the caller or keep throwing in ${t.fn}().`,
})

export const nullReturn = rule<NullReturn>({
  id: 'null-return',
  find: findNullReturns,
  naive: (t) => claim(t, [at(t.path, t.line, 'returns null on a miss')]),
  check: (t, probe: Probe) => {
    const hits = search(probe, `${t.fn}(`)
    if (hits === undefined) {
      return 'pending'
    }
    return firstClaim(
      hits
        .filter((h) => h.path !== t.path && !/function\s/.test(h.text))
        .map((h) => {
          const window = read(probe, h.path, h.line - 2, h.line + 6)
          if (window === undefined) {
            return 'pending'
          }
          return unguarded(window, h.line, t.fn)
            ? claim(t, [
                at(t.path, t.line, 'returns null on a miss'),
                at(h.path, h.line, 'uses the result without a guard'),
              ])
            : 'clear'
        }),
    )
  },
})
