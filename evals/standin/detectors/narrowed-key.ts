// A key that was built from several interpolated parts now leaves one out. Entries that differed
// only in the omitted part share a key from now on. That matters only if call sites really pass
// different values for that part, which the stand-in reads from the call sites.
import { at, firstClaim, rule } from '../detector'
import type { Claim, Outcome, Target } from '../detector'
import { deletedWith } from '../diff-view'
import type { DiffFile } from '../diff-view'
import { callArguments, enclosingFunction, isDeclaration, search } from '../probe'

interface Narrowed extends Target {
  /** Names that were interpolated into the old key and are absent from the new one. */
  dropped: Array<string>
}

const RETURN = /^\s*return\b/
const INTERPOLATION = /\$\{\s*(\w+)\s*\}/g

const interpolated = (text: string) => [...text.matchAll(INTERPOLATION)].map((m) => m[1] ?? '')

const find = (files: Array<DiffFile>): Array<Narrowed> =>
  files.flatMap((file) =>
    file.lines.flatMap((l) => {
      if (l.kind !== 'add' || !l.line || !RETURN.test(l.text)) {
        return []
      }
      const old = deletedWith(file, l)
        .filter((d) => RETURN.test(d.text))
        .map((d) => interpolated(d.text))
        .find((names) => names.length >= 2)
      const dropped = (old ?? []).filter((name) => !new RegExp(`\\b${name}\\b`).test(l.text))
      return dropped.length > 0 ? [{ path: file.path, line: l.line, dropped }] : []
    }),
  )

const claim = (fn: string, part: string, evidence: Array<string>): Claim => ({
  title: `${fn}() no longer includes ${part} in the key, so different ${part} values collide`,
  severity: 'major',
  trigger: `Two callers pass different values of ${part} with the same id.`,
  consequence: `They read and overwrite one entry, so one caller is served the other's data.`,
  explanation: `The key used to be built from ${part} and the id; it is now the id alone. Callers still pass different values of ${part}.`,
  evidence,
  suggestion: `Keep ${part} in the key.`,
})

export const narrowedKey = rule<Narrowed>({
  id: 'narrowed-key',
  find,
  naive: (t) =>
    claim('The function', t.dropped[0] ?? 'a part', [
      at(t.path, t.line, 'the key no longer includes a part it used to'),
    ]),
  check: (t, probe) => {
    const fn = enclosingFunction(probe, t.path, t.line)
    if (fn === undefined) {
      return 'pending'
    }
    if (fn === null) {
      return 'clear'
    }
    const hits = search(probe, `${fn.name}(`)
    if (hits === undefined) {
      return 'pending'
    }
    const sites = hits.filter((h) => h.path !== t.path && !isDeclaration(h.text, fn.name))
    return firstClaim(
      t.dropped.map((part): Outcome => {
        const index = fn.params.indexOf(part)
        if (index < 0) {
          return 'clear'
        }
        const byValue = new Map<string, (typeof sites)[number]>()
        for (const site of sites) {
          const value = callArguments(site.text, fn.name)?.[index]
          if (value && !byValue.has(value)) {
            byValue.set(value, site)
          }
        }
        const [a, b] = [...byValue.values()]
        return a && b
          ? claim(fn.name, part, [
              at(t.path, t.line, `the key no longer includes ${part}`),
              at(a.path, a.line, `passes a ${part} value`),
              at(b.path, b.line, `passes a different ${part} value`),
            ])
          : 'clear'
      }),
    )
  },
})
