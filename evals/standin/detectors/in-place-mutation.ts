// A function that sorted a copy now sorts its argument in place. A caller that passes a long-lived
// array (a bare variable) now has it reordered under it; a caller that passes a fresh value is fine.
import { at, firstClaim, rule } from '../detector'
import type { Claim, Target } from '../detector'
import { deletedWith } from '../diff-view'
import type { DiffFile } from '../diff-view'
import { callArguments, enclosingFunction, isDeclaration, search } from '../probe'

interface InPlace extends Target {
  param: string
  method: string
}

const find = (files: Array<DiffFile>): Array<InPlace> =>
  files.flatMap((file) =>
    file.lines.flatMap((l) => {
      const m = l.kind === 'add' && l.line ? /\b(\w+)\.(sort|reverse|splice)\(/.exec(l.text) : null
      const param = m?.[1]
      if (!m || !param || !l.line) {
        return []
      }
      const copied = deletedWith(file, l).some((d) =>
        new RegExp(
          `\\[\\.\\.\\.${param}\\]\\.${m[2]}\\(|${param}\\.slice\\(\\)\\.${m[2]}\\(|Array\\.from\\(${param}\\)\\.${m[2]}\\(`,
        ).test(d.text),
      )
      return copied ? [{ path: file.path, line: l.line, param, method: m[2] ?? 'sort' }] : []
    }),
  )

const claim = (fn: string, t: InPlace, evidence: Array<string>): Claim => ({
  title: `${fn}() now ${t.method}s its argument in place and a caller shares that array`,
  severity: 'major',
  trigger: `Calling ${fn}() with an array the caller keeps using.`,
  consequence: `The caller's array is reordered, so code that relies on its original order returns wrong results.`,
  explanation: `${fn}() used to ${t.method} a copy. It now mutates ${t.param}, and an unchanged caller passes a long-lived array directly.`,
  evidence,
  suggestion: `Copy ${t.param} before calling ${t.method}().`,
})

export const inPlaceMutation = rule<InPlace>({
  id: 'in-place-mutation',
  find,
  naive: (t) =>
    claim('The function', t, [at(t.path, t.line, `${t.param} is ${t.method}ed in place`)]),
  check: (t, probe) => {
    const fn = enclosingFunction(probe, t.path, t.line)
    if (fn === undefined) {
      return 'pending'
    }
    const index = fn?.params.indexOf(t.param) ?? -1
    if (!fn || index < 0) {
      return 'clear'
    }
    const hits = search(probe, `${fn.name}(`)
    if (hits === undefined) {
      return 'pending'
    }
    return firstClaim(
      hits
        .filter((h) => h.path !== t.path && !isDeclaration(h.text, fn.name))
        .map((h) => {
          const arg = (callArguments(h.text, fn.name)?.[index] ?? '').trim()
          return /^[\w$.]+$/.test(arg)
            ? claim(fn.name, t, [
                at(t.path, t.line, `${t.param} is ${t.method}ed in place`),
                at(h.path, h.line, `passes ${arg} directly`),
              ])
            : 'clear'
        }),
    )
  },
})
