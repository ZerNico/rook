// A value that used to be transformed or checked before reaching a SQL string or a file path now
// reaches it as is. That matters only if some caller passes request-controlled data.
import { at, firstClaim, rule } from '../detector'
import type { Claim, Target } from '../detector'
import { deletedWith } from '../diff-view'
import type { DiffFile } from '../diff-view'
import { callArguments, enclosingFunction, isDeclaration, read, search } from '../probe'

interface Sink extends Target {
  param: string
  kind: 'sql' | 'path'
}

const SQL = /\b(?:SELECT|INSERT|UPDATE|DELETE|ORDER BY|WHERE)\b[^`]*\$\{\s*(\w+)\s*\}/i
const FS =
  /\b(?:readFile(?:Sync)?|createReadStream|writeFile(?:Sync)?|unlink|rm|sendFile)\(\s*(?:join|resolve)\(([^)]*)\)/
const TAINT = /\b(?:req|request|ctx)\.(?:query|body|params|headers)\b|searchParams|formData\(/

const sinkOf = (text: string): Array<{ param: string; kind: Sink['kind'] }> => {
  const sql = SQL.exec(text)?.[1]
  const fs = FS.exec(text)?.[1]
  return [
    ...(sql ? [{ param: sql, kind: 'sql' as const }] : []),
    ...(fs
      ? fs
          .split(',')
          .map((a) => a.trim())
          .filter((a) => /^[A-Za-z_$][\w$]*$/.test(a))
          .map((param) => ({ param, kind: 'path' as const }))
      : []),
  ]
}

const find = (files: Array<DiffFile>): Array<Sink> =>
  files.flatMap((file) =>
    file.lines.flatMap((l) =>
      l.kind === 'add' && l.line
        ? sinkOf(l.text)
            .filter((s) =>
              deletedWith(file, l).some((d) => new RegExp(`\\b${s.param}\\b`).test(d.text)),
            )
            .map((s) => ({ path: file.path, line: l.line ?? 0, ...s }))
        : [],
    ),
  )

const claim = (t: Sink, evidence: Array<string>): Claim =>
  t.kind === 'sql'
    ? {
        title: `${t.param} is interpolated into SQL without validation`,
        severity: 'critical',
        trigger: `A caller passes request-controlled text as ${t.param}.`,
        consequence: `The text becomes part of the query, allowing SQL injection.`,
        explanation: `The change removes the lookup that restricted ${t.param} and interpolates it into the query. A caller passes request data to it.`,
        evidence,
        suggestion: `Map ${t.param} through an allowlist before building the query.`,
      }
    : {
        title: `${t.param} reaches a file path without being reduced to a file name`,
        severity: 'critical',
        trigger: `A caller passes request-controlled text such as ../ segments as ${t.param}.`,
        consequence: `The path escapes the intended directory, exposing arbitrary files.`,
        explanation: `The change removes the step that confined ${t.param} to one file name before it is joined into a path. A caller passes request data to it.`,
        evidence,
        suggestion: `Restrict ${t.param} to a base name or verify the resolved path stays inside the root.`,
      }

const assignedFromTaint = (name: string, window: Map<number, string>, before: number) =>
  [...window].some(
    ([n, text]) =>
      n <= before &&
      TAINT.test(text) &&
      new RegExp(`(?:const|let|var)\\s+(?:\\{[^}]*\\b${name}\\b[^}]*\\}|${name}\\b)`).test(text),
  )

export const unsanitizedSink = rule<Sink>({
  id: 'unsanitized-sink',
  find,
  naive: (t) => claim(t, [at(t.path, t.line, `${t.param} reaches the sink as is`)]),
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
          const window = read(probe, h.path, h.line - 8, h.line)
          if (window === undefined) {
            return 'pending'
          }
          const arg = callArguments(h.text, fn.name)?.[index] ?? ''
          const names = arg.match(/[A-Za-z_$][\w$]*/g) ?? []
          const tainted = TAINT.test(arg) || names.some((n) => assignedFromTaint(n, window, h.line))
          return tainted
            ? claim(t, [
                at(
                  t.path,
                  t.line,
                  `${t.param} reaches the ${t.kind === 'sql' ? 'query' : 'path'} as is`,
                ),
                at(h.path, h.line, 'passes request-controlled data'),
              ])
            : 'clear'
        }),
    )
  },
})
