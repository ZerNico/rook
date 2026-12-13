// A `param ?? default` fallback was removed. Callers that omit that argument now get undefined
// behavior; callers that always pass it are unaffected.
import { at, firstClaim, rule } from '../detector'
import type { Claim, Target } from '../detector'
import { deletedWith } from '../diff-view'
import type { DiffFile } from '../diff-view'
import { callArguments, enclosingFunction, isDeclaration, search } from '../probe'

interface Dropped extends Target {
  param: string
  fallback: string
}

const find = (files: Array<DiffFile>): Array<Dropped> =>
  files.flatMap((file) =>
    file.lines.flatMap((l) => {
      const assign =
        l.kind === 'add' && l.line ? /^\s*(?:const|let)\s+(\w+)\s*=\s*(\w+)\s*$/.exec(l.text) : null
      if (!assign || !l.line) {
        return []
      }
      const [, target = '', param = ''] = assign
      const old = deletedWith(file, l).flatMap((d) => {
        const m = new RegExp(
          `^\\s*(?:const|let)\\s+${target}\\s*=\\s*${param}\\s*(?:\\?\\?|\\|\\|)\\s*(.+?)\\s*$`,
        ).exec(d.text)
        return m ? [m[1] ?? ''] : []
      })[0]
      return old ? [{ path: file.path, line: l.line, param, fallback: old }] : []
    }),
  )

const claim = (fn: string, t: Dropped, evidence: Array<string>): Claim => ({
  title: `${fn}() no longer defaults ${t.param}, and a caller omits it`,
  severity: 'major',
  trigger: `Calling ${fn}() without the ${t.param} argument.`,
  consequence: `${t.param} is undefined, so the computation that used it produces NaN or an empty result.`,
  explanation: `The change removes the ${t.fallback} fallback for ${t.param}. An unchanged caller still omits that argument.`,
  evidence,
  suggestion: `Restore the fallback or pass ${t.param} from every caller.`,
})

export const droppedDefault = rule<Dropped>({
  id: 'dropped-default',
  find,
  naive: (t) =>
    claim('The function', t, [at(t.path, t.line, `${t.param} has no fallback any more`)]),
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
          const args = callArguments(h.text, fn.name) ?? []
          return args.length <= index || args[index] === 'undefined'
            ? claim(fn.name, t, [
                at(t.path, t.line, `${t.param} has no fallback any more`),
                at(h.path, h.line, `calls it without ${t.param}`),
              ])
            : 'clear'
        }),
    )
  },
})
