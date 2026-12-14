// Run eval cases against any OpenAI-compatible endpoint and score the outcome.
import type { ReviewResult } from '../packages/core/src/index'
import { reviewWith, runEffect } from '../packages/reviewer/src/index'
import type { ModelConfig } from '../packages/reviewer/src/index'
import type { EvalCase } from './cases'
import { makeRepo } from './repo'

/**
 * Coarse reason a case did not run to a result. Raw error text is never kept: provider and network
 * errors can carry endpoint URLs, model names, request fragments or credentials.
 */
export type ErrorKind = 'aborted' | 'timeout' | 'configuration' | 'provider' | 'other'

export const classifyError = (error: unknown): ErrorKind => {
  const name = error instanceof Error ? error.name : ''
  const text = (error instanceof Error ? error.message : String(error)).toLowerCase()
  if (name === 'AbortError' || /\babort|\bcancel|\binterrupt/.test(text)) {
    return 'aborted'
  }
  if (/\btimed? ?out\b|\btimeout\b/.test(text)) {
    return 'timeout'
  }
  if (name === 'ConfigError' || /\bbase url\b|\bmodel name\b|\bapi key\b/.test(text)) {
    return 'configuration'
  }
  if (
    /\bstatus\b|\bhttp|\b[45]\d\d\b|\bprovider\b|\bmodel\b|\brate limit|\bfetch|\bconnect|\beconn|\bnetwork|\bsocket|\bendpoint/.test(
      text,
    )
  ) {
    return 'provider'
  }
  return 'other'
}

export interface CaseScore {
  name: string
  kind: EvalCase['kind']
  ok: boolean
  found: number
  missed: number
  falsePositives: number
  invalidAnchors: number
  duplicates: number
  /** Candidates dropped by validation or verification (including rejected claims). */
  rejected: number
  complete: boolean
  ms: number
  usage: ReviewResult['usage']
  /** Set when the run failed outright; a classification only, never the error message. */
  error?: ErrorKind
}

export const scoreResult = (c: EvalCase, result: ReviewResult, ms: number): CaseScore => {
  const hit = (f: { path: string; line: number }) =>
    c.expected.some((e) => e.path === f.path && e.line === f.line)
  const found = c.expected.filter((e) =>
    result.findings.some((f) => f.path === e.path && f.line === e.line),
  ).length
  const falsePositives = result.findings.filter((f) => !hit(f)).length
  const missed = c.expected.length - found
  return {
    name: c.name,
    kind: c.kind,
    ok: missed === 0 && falsePositives === 0 && result.complete,
    found,
    missed,
    falsePositives,
    invalidAnchors: result.rejected.filter((r) =>
      /^Set aside because it points at .* not an added line/.test(r.reason),
    ).length,
    duplicates: result.rejected.filter((r) => r.reason.startsWith('Duplicate')).length,
    rejected: result.rejected.length,
    complete: result.complete,
    ms,
    usage: result.usage,
  }
}

export const runCase = async (
  c: EvalCase,
  model: ModelConfig,
  signal?: AbortSignal,
): Promise<CaseScore> => {
  const repo = makeRepo({ base: c.base, changes: [c.change] })
  const started = Date.now()
  try {
    const result = await runEffect(
      reviewWith({
        cwd: repo.dir,
        base: repo.commits.base,
        head: repo.commits.head,
        title: c.title,
        model,
      }),
      signal,
    )
    return scoreResult(c, result, Date.now() - started)
  } catch (error) {
    return {
      name: c.name,
      kind: c.kind,
      ok: false,
      found: 0,
      missed: c.expected.length,
      falsePositives: 0,
      invalidAnchors: 0,
      duplicates: 0,
      rejected: 0,
      complete: false,
      ms: Date.now() - started,
      usage: { inputTokens: null, outputTokens: null, toolCalls: 0 },
      error: classifyError(error),
    }
  } finally {
    repo.cleanup()
  }
}

/** Both halves of a pair judged together: the regression found and the clean half left silent. */
export interface PairScore {
  pair: string
  bugClass: string
  heldOut: boolean
  /** The regression half found its expected anchor with no false positive. */
  regressionOk: boolean
  /** The clean half produced no finding and completed. */
  cleanOk: boolean
  /** Only a pair where both halves pass counts: a reviewer that flags everything passes one half. */
  resolved: boolean
}

export const scorePairs = (
  cases: ReadonlyArray<EvalCase>,
  scores: ReadonlyArray<CaseScore>,
): Array<PairScore> => {
  const byName = new Map(scores.map((s) => [s.name, s]))
  const pairs = new Map<string, Array<EvalCase>>()
  for (const c of cases) {
    pairs.set(c.pair, [...(pairs.get(c.pair) ?? []), c])
  }
  return [...pairs].flatMap(([pair, halves]) => {
    const regression = halves.find((c) => c.kind === 'regression')
    const clean = halves.find((c) => c.kind === 'clean')
    const a = regression ? byName.get(regression.name) : undefined
    const b = clean ? byName.get(clean.name) : undefined
    if (!regression || !clean || !a || !b) {
      return []
    }
    return [
      {
        pair,
        bugClass: regression.bugClass,
        heldOut: regression.heldOut === true,
        regressionOk: a.ok,
        cleanOk: b.ok,
        resolved: a.ok && b.ok,
      },
    ]
  })
}

const share = (n: number, of: number) => `${n}/${of}`

/** Pairs resolved overall, per split and per bug class. */
export const formatPairs = (pairs: ReadonlyArray<PairScore>) => {
  const row = (p: PairScore) =>
    `${p.resolved ? 'PASS' : 'FAIL'}  ${p.pair.padEnd(22)} ${p.bugClass.padEnd(22)} ` +
    `${p.heldOut ? 'held-out' : 'dev     '} regression ${p.regressionOk ? 'ok' : 'FAIL'} clean ${p.cleanOk ? 'ok' : 'FAIL'}`
  const count = (list: ReadonlyArray<PairScore>) =>
    share(list.filter((p) => p.resolved).length, list.length)
  return [
    ...pairs.map(row),
    `pairs resolved: ${count(pairs)} (dev ${count(pairs.filter((p) => !p.heldOut))}, held-out ${count(pairs.filter((p) => p.heldOut))})`,
    `regressions found: ${share(pairs.filter((p) => p.regressionOk).length, pairs.length)}, clean halves silent: ${share(pairs.filter((p) => p.cleanOk).length, pairs.length)}`,
  ].join('\n')
}

export const formatScores = (scores: Array<CaseScore>) => {
  const rows = scores.map(
    (s) =>
      `${s.ok ? 'PASS' : 'FAIL'}  ${s.name.padEnd(28)} found ${s.found} missed ${s.missed} fp ${s.falsePositives} ` +
      `invalid ${s.invalidAnchors} dup ${s.duplicates} ${s.complete ? 'complete' : 'INCOMPLETE'} ${s.ms}ms ` +
      `tokens ${s.usage.inputTokens ?? '?'}/${s.usage.outputTokens ?? '?'} tools ${s.usage.toolCalls}` +
      (s.error ? `  error: ${s.error}` : ''),
  )
  const passed = scores.filter((s) => s.ok).length
  return [...rows, `${passed}/${scores.length} cases passed`].join('\n')
}
