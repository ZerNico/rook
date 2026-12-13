// A property of a returned or declared shape was renamed. An unchanged module that imports the
// changed file and still reads the old name now gets undefined.
import { at, firstClaim, rule } from '../detector'
import type { Claim, Target } from '../detector'
import { addedWith, deletedWith } from '../diff-view'
import type { DiffFile } from '../diff-view'
import { importsModule, read, search } from '../probe'

interface Renamed extends Target {
  from: string
  to: string
}

const KEY = /^(\s*)(\w+)\??\s*:\s*(.+?),?\s*$/

const find = (files: Array<DiffFile>): Array<Renamed> => {
  const out: Array<Renamed> = []
  for (const file of files) {
    const seen = new Set<string>()
    for (const l of file.lines) {
      const key = l.kind === 'add' && l.line ? KEY.exec(l.text) : null
      if (!key || !l.line) {
        continue
      }
      const [, , to = '', rest = ''] = key
      const old = deletedWith(file, l).flatMap((d) => {
        const k = KEY.exec(d.text)
        return k && k[3] === rest && k[2] !== to ? [k[2] ?? ''] : []
      })[0]
      const stillThere = addedWith(file, l).some((a) => KEY.exec(a.text)?.[2] === old)
      if (old && !stillThere && !seen.has(old)) {
        seen.add(old)
        out.push({ path: file.path, line: l.line, from: old, to })
      }
    }
  }
  return out
}

const claim = (t: Renamed, evidence: Array<string>): Claim => ({
  title: `Property ${t.from} was renamed to ${t.to} but a consumer still reads ${t.from}`,
  severity: 'major',
  trigger: `Any code path that formats or uses the result and reads .${t.from}.`,
  consequence: `.${t.from} is now undefined, so the consumer prints or computes with undefined.`,
  explanation: `The change renames ${t.from} to ${t.to} in the shape this module produces. An unchanged module that imports it still reads .${t.from}.`,
  evidence,
  suggestion: `Update the consumer to read ${t.to}, or keep ${t.from} as an alias.`,
})

export const removedProperty = rule<Renamed>({
  id: 'removed-property',
  find,
  naive: (t) => claim(t, [at(t.path, t.line, `${t.from} is renamed to ${t.to}`)]),
  check: (t, probe) => {
    const hits = search(probe, `.${t.from}`)
    if (hits === undefined) {
      return 'pending'
    }
    const reads = hits.filter(
      (h) => h.path !== t.path && new RegExp(`\\.${t.from}\\b`).test(h.text),
    )
    return firstClaim(
      reads.map((h) => {
        const head = read(probe, h.path, 1, 30)
        if (head === undefined) {
          return 'pending'
        }
        return importsModule(head, t.path)
          ? claim(t, [
              at(t.path, t.line, `${t.from} is renamed to ${t.to}`),
              at(h.path, h.line, `still reads .${t.from}`),
            ])
          : 'clear'
      }),
    )
  },
})
