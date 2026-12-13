// A call was wrapped in a retry helper. Retrying is only safe if the callee is idempotent, which
// the stand-in decides by reading the callee's definition.
import { at, rule } from '../detector'
import type { Claim, Target } from '../detector'
import { deletedWith } from '../diff-view'
import type { DiffFile } from '../diff-view'
import { read, search } from '../probe'

interface Retried extends Target {
  callee: string
}

const RETRY =
  /\b(?:withRetry|retry|retrying|retryAsync|pRetry)\(\s*(?:async\s*)?\(\s*\)\s*=>\s*(?:await\s+)?(\w+)\(/

const find = (files: Array<DiffFile>): Array<Retried> =>
  files.flatMap((file) =>
    file.lines.flatMap((l) => {
      const callee = l.kind === 'add' && l.line ? RETRY.exec(l.text)?.[1] : undefined
      return callee && l.line && deletedWith(file, l).some((d) => d.text.includes(`${callee}(`))
        ? [{ path: file.path, line: l.line, callee }]
        : []
    }),
  )

const claim = (t: Retried, evidence: Array<string>): Claim => ({
  title: `${t.callee}() is retried but is not idempotent`,
  severity: 'major',
  trigger: `${t.callee}() succeeds on the server but the response is lost or times out, so the helper retries.`,
  consequence: `The side effect happens more than once, for example a duplicate message or charge.`,
  explanation: `The change wraps ${t.callee}() in a retry helper. ${t.callee}() sends a mutating request and carries no idempotency key.`,
  evidence,
  suggestion: `Send an idempotency key with the request or do not retry ${t.callee}().`,
})

const MUTATING = /method:\s*['"](?:POST|PUT|PATCH|DELETE)['"]|\.(?:post|put|patch|delete)\(/
const SAFE = /idempoten|dedup/i

export const retryWrapper = rule<Retried>({
  id: 'retry-wrapper',
  find,
  naive: (t) => claim(t, [at(t.path, t.line, `${t.callee}() is retried`)]),
  check: (t, probe) => {
    const defs = search(probe, `function ${t.callee}(`)
    if (defs === undefined) {
      return 'pending'
    }
    const def = defs.find((h) => h.path !== t.path)
    if (!def) {
      return 'clear'
    }
    const window = read(probe, def.path, def.line, def.line + 30)
    if (window === undefined) {
      return 'pending'
    }
    const body: Array<string> = []
    for (const [n, text] of [...window].toSorted(([a], [b]) => a - b)) {
      if (n > def.line && /^}/.test(text)) {
        break
      }
      body.push(text)
    }
    const source = body.join('\n')
    return MUTATING.test(source) && !SAFE.test(source)
      ? claim(t, [
          at(t.path, t.line, `${t.callee}() is retried`),
          at(def.path, def.line, `${t.callee}() sends a mutating request with no idempotency key`),
        ])
      : 'clear'
  },
})
