// A fallback `return` became a `throw`. A caller that is not inside a try block now lets the
// exception escape where it used to get a value.
import { at, firstClaim, rule } from '../detector'
import type { Claim, Target } from '../detector'
import { deletedWith } from '../diff-view'
import type { DiffFile } from '../diff-view'
import { enclosingFunction, isDeclaration, read, search } from '../probe'

type Thrown = Target

const find = (files: Array<DiffFile>): Array<Thrown> =>
  files.flatMap((file) =>
    file.lines.flatMap((l) =>
      l.kind === 'add' &&
      l.line &&
      /^\s*throw\b/.test(l.text) &&
      deletedWith(file, l).some((d) => /\breturn\b/.test(d.text))
        ? [{ path: file.path, line: l.line }]
        : [],
    ),
  )

const claim = (fn: string, t: Thrown, evidence: Array<string>): Claim => ({
  title: `${fn}() now throws instead of returning a fallback, and a caller does not catch it`,
  severity: 'major',
  trigger: `Calling ${fn}() with input that used to take the fallback path.`,
  consequence: `The exception escapes the unprotected caller and fails the whole operation.`,
  explanation: `${fn}() used to return a value on this path and now throws. An unchanged caller calls it outside any try block.`,
  evidence: evidence.length > 0 ? evidence : [at(t.path, t.line, 'throws on the fallback path')],
  suggestion: `Catch the error in the caller or keep returning a fallback from ${fn}().`,
})

export const newThrow = rule<Thrown>({
  id: 'new-throw',
  find,
  naive: (t) => claim('The function', t, []),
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
    return firstClaim(
      hits
        .filter((h) => h.path !== t.path && !isDeclaration(h.text, fn.name))
        .map((h) => {
          const window = read(probe, h.path, h.line - 6, h.line + 3)
          if (window === undefined) {
            return 'pending'
          }
          const protectedCall = [...window].some(([n, text]) => n <= h.line && /\btry\b/.test(text))
          return protectedCall
            ? 'clear'
            : claim(fn.name, t, [
                at(t.path, t.line, 'throws on the fallback path'),
                at(h.path, h.line, 'calls it outside a try block'),
              ])
        }),
    )
  },
})
