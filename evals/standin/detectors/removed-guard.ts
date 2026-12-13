// An authentication or authorization middleware was dropped from one route. That is only safe if
// the same middleware is applied to the router or app that mounts it.
import { at, rule } from '../detector'
import type { Claim, Target } from '../detector'
import { deletedWith } from '../diff-view'
import type { DiffFile } from '../diff-view'
import { callArguments, search } from '../probe'

interface Dropped extends Target {
  guard: string
  route: string
}

const AUTHISH =
  /^(?:require|ensure|authenticate|authorize|protect|verify)\w*$|Auth|Admin|Permission|Guard|Session|Role/
const ROUTE = /\b(\w+)\.(get|post|put|patch|delete|all)\(/

const tokens = (text: string, method: string) =>
  (callArguments(text, `${method}`) ?? []).flatMap((a) => (/^[A-Za-z_$][\w$]*$/.test(a) ? [a] : []))

const find = (files: Array<DiffFile>): Array<Dropped> =>
  files.flatMap((file) =>
    file.lines.flatMap((l) => {
      const call = l.kind === 'add' && l.line ? ROUTE.exec(l.text) : null
      if (!call || !l.line) {
        return []
      }
      const prefix = `${call[1]}.${call[2]}`
      const route = /\(\s*(['"`][^'"`]*['"`])/.exec(l.text)?.[1] ?? ''
      return deletedWith(file, l).flatMap((d) => {
        if (!d.text.includes(prefix) || !d.text.includes(route)) {
          return []
        }
        const after = new Set(tokens(l.text, `${call[2]}`))
        const guard = tokens(d.text, `${call[2]}`).find((t) => AUTHISH.test(t) && !after.has(t))
        return guard ? [{ path: file.path, line: l.line ?? 0, guard, route }] : []
      })
    }),
  )

const claim = (t: Dropped, evidence: Array<string>): Claim => ({
  title: `Route ${t.route} no longer runs ${t.guard}`,
  severity: 'critical',
  trigger: `An unauthenticated request to ${t.route}.`,
  consequence: `The handler runs without the ${t.guard} check, so callers who should be rejected can reach it.`,
  explanation: `The change removes ${t.guard} from ${t.route}. Nothing that mounts this router applies it either.`,
  evidence,
  suggestion: `Keep ${t.guard} on the route or apply it where the router is mounted.`,
})

export const removedGuard = rule<Dropped>({
  id: 'removed-guard',
  find,
  naive: (t) => claim(t, [at(t.path, t.line, `${t.guard} is removed from the route`)]),
  check: (t, probe) => {
    const hits = search(probe, t.guard)
    if (hits === undefined) {
      return 'pending'
    }
    const covered = hits.some((h) => /\.use\(/.test(h.text) && h.text.includes(t.guard))
    if (covered) {
      return 'clear'
    }
    const other = hits.find(
      (h) => h.path === t.path && h.line !== t.line && !/^import\b/.test(h.text),
    )
    return claim(t, [
      at(t.path, t.line, `${t.guard} is removed from the route`),
      ...(other
        ? [at(other.path, other.line, `${t.guard} is still applied route by route here`)]
        : []),
    ])
  },
})
