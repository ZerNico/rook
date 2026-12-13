// Two awaited calls that used to run in order now run concurrently. That is only safe if the
// second does not depend on state the first writes, which the stand-in reads from both definitions.
import { at, rule } from '../detector'
import type { Claim, Target } from '../detector'
import { deletedWith } from '../diff-view'
import type { DiffFile } from '../diff-view'
import { read, search } from '../probe'
import type { Probe } from '../probe'

interface Parallel extends Target {
  first: string
  second: string
}

const ALL = /Promise\.all\(\s*\[\s*(\w+)\([^)]*\)\s*,\s*(\w+)\([^)]*\)\s*\]\s*\)/

const find = (files: Array<DiffFile>): Array<Parallel> =>
  files.flatMap((file) =>
    file.lines.flatMap((l) => {
      const m = l.kind === 'add' && l.line ? ALL.exec(l.text) : null
      const [, first = '', second = ''] = m ?? []
      if (!m || !l.line) {
        return []
      }
      const dels = deletedWith(file, l).map((d) => d.text)
      const a = dels.findIndex((d) => d.includes(`await ${first}(`))
      const b = dels.findIndex((d) => d.includes(`await ${second}(`))
      return a >= 0 && b > a ? [{ path: file.path, line: l.line, first, second }] : []
    }),
  )

const claim = (t: Parallel, evidence: Array<string>): Claim => ({
  title: `${t.first}() and ${t.second}() now run concurrently but ${t.second}() depends on ${t.first}()`,
  severity: 'major',
  trigger: `Calling the function when ${t.first}() has not finished writing before ${t.second}() starts.`,
  consequence: `${t.second}() reads or updates state that ${t.first}() has not written yet, so it fails or works on missing data.`,
  explanation: `The change replaces sequential awaits with Promise.all. ${t.second}() uses the same state that ${t.first}() writes.`,
  evidence,
  suggestion: `Keep the two calls sequential.`,
})

const WRITES = /\b(\w+)\.(?:set|add|push|delete|splice|unshift)\(/g
const READS = /\b(\w+)\.(?:get|has|find|filter|includes|values|keys|entries)\(/g

const names = (source: string, pattern: RegExp) =>
  new Set([...source.matchAll(pattern)].map((m) => m[1] ?? ''))

const body = (probe: Probe, fn: string) => {
  const defs = search(probe, `function ${fn}(`)
  if (defs === undefined) {
    return undefined
  }
  const def = defs[0]
  if (!def) {
    return { path: '', line: 0, source: '' }
  }
  const window = read(probe, def.path, def.line, def.line + 25)
  if (window === undefined) {
    return undefined
  }
  const lines: Array<string> = []
  for (const [n, text] of [...window].toSorted(([a], [b]) => a - b)) {
    if (n > def.line && /^}/.test(text)) {
      break
    }
    lines.push(text)
  }
  return { path: def.path, line: def.line, source: lines.join('\n') }
}

export const parallelOrder = rule<Parallel>({
  id: 'parallel-order',
  find,
  naive: (t) => claim(t, [at(t.path, t.line, `${t.first}() and ${t.second}() run concurrently`)]),
  check: (t, probe) => {
    const first = body(probe, t.first)
    const second = body(probe, t.second)
    if (first === undefined || second === undefined) {
      return 'pending'
    }
    const written = names(first.source, WRITES)
    const shared = [...names(second.source, READS), ...names(second.source, WRITES)].find((n) =>
      written.has(n),
    )
    return shared
      ? claim(t, [
          at(t.path, t.line, `${t.first}() and ${t.second}() run concurrently`),
          at(first.path, first.line, `${t.first}() writes ${shared}`),
          at(second.path, second.line, `${t.second}() uses ${shared}`),
        ])
      : 'clear'
  },
})
