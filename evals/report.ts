// Machine-readable report of one eval run. Built from an explicit allowlist of numbers, booleans
// and fixed names: no prompts, no model output, no error text, and nothing about the endpoint
// (URL, host, model name, key file). Fixture pair names and bug classes are part of the suite and
// not private.
import { writeFileSync } from 'node:fs'
import type { EvalCase } from './pair'
import type { CaseScore, ErrorKind, PairScore } from './score'
import { suiteDigest, suiteVersion } from './suite'

export const reportSchemaVersion = 1

export interface ReportCase {
  name: string
  pair: string
  kind: EvalCase['kind']
  ok: boolean
  found: number
  missed: number
  falsePositives: number
  invalidAnchors: number
  duplicates: number
  rejected: number
  complete: boolean
  ms: number
  /** null when the provider reported no usage. */
  inputTokens: number | null
  outputTokens: number | null
  toolCalls: number
  error: ErrorKind | null
}

export interface ReportPair {
  pair: string
  bugClass: string
  split: 'dev' | 'held-out'
  /** Digest of both halves, to tell whether a pair is the same fixture as in another report. */
  digest: string
  regressionOk: boolean
  cleanOk: boolean
  resolved: boolean
}

export interface Report {
  schemaVersion: typeof reportSchemaVersion
  generatedAt: string
  /** Scores are comparable only between reports with the same suite version and digest. */
  suite: { version: number; digest: string }
  mode: 'scripted-offline' | 'live'
  selection: { split: 'all' | 'dev' | 'held-out'; pairs: Array<string> | null }
  /** False when the run stopped before every selected case had a score. */
  finished: boolean
  totals: {
    selectedCases: number
    ranCases: number
    passedCases: number
    failedWithError: number
    pairs: number
    pairsResolved: number
    regressionsFound: number
    cleanSilent: number
    /** Sum of case times. Cases run one after another. */
    ms: number
    medianMs: number | null
    /** Nearest-rank 95th percentile. */
    p95Ms: number | null
    inputTokens: number
    outputTokens: number
    toolCalls: number
    /** Cases whose provider reported no token usage; the token sums leave them out. */
    casesWithoutUsage: number
  }
  pairs: Array<ReportPair>
  cases: Array<ReportCase>
}

// Whatever a caller stored in `error`, only one of these fixed words can reach the report.
const errorKinds: ReadonlySet<string> = new Set<ErrorKind>([
  'aborted',
  'timeout',
  'configuration',
  'provider',
  'other',
])

const median = (sorted: ReadonlyArray<number>) => {
  const mid = Math.floor(sorted.length / 2)
  return sorted.length === 0
    ? null
    : sorted.length % 2 === 1
      ? (sorted[mid] ?? null)
      : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
}

const nearestRank = (sorted: ReadonlyArray<number>, p: number) =>
  sorted.length === 0 ? null : (sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? null)

const sum = (values: ReadonlyArray<number>) => values.reduce((a, b) => a + b, 0)

export interface ReportInput {
  mode: Report['mode']
  split: Report['selection']['split']
  pairIds: ReadonlyArray<string>
  /** Every case the run selected, in order. */
  selected: ReadonlyArray<EvalCase>
  /** Scores for the cases that ran. */
  scores: ReadonlyArray<CaseScore>
  pairs: ReadonlyArray<PairScore>
  now?: Date
}

export const buildReport = (input: ReportInput): Report => {
  const byName = new Map(input.selected.map((c) => [c.name, c]))
  const times = input.scores.map((s) => s.ms).toSorted((a, b) => a - b)
  const halves = (pair: string) => input.selected.filter((c) => c.pair === pair)
  return {
    schemaVersion: reportSchemaVersion,
    generatedAt: (input.now ?? new Date()).toISOString(),
    suite: { version: suiteVersion, digest: suiteDigest(input.selected) },
    mode: input.mode,
    selection: { split: input.split, pairs: input.pairIds.length > 0 ? [...input.pairIds] : null },
    finished: input.scores.length === input.selected.length,
    totals: {
      selectedCases: input.selected.length,
      ranCases: input.scores.length,
      passedCases: input.scores.filter((s) => s.ok).length,
      failedWithError: input.scores.filter((s) => s.error !== undefined).length,
      pairs: input.pairs.length,
      pairsResolved: input.pairs.filter((p) => p.resolved).length,
      regressionsFound: input.pairs.filter((p) => p.regressionOk).length,
      cleanSilent: input.pairs.filter((p) => p.cleanOk).length,
      ms: sum(times),
      medianMs: median(times),
      p95Ms: nearestRank(times, 0.95),
      inputTokens: sum(input.scores.map((s) => s.usage.inputTokens ?? 0)),
      outputTokens: sum(input.scores.map((s) => s.usage.outputTokens ?? 0)),
      toolCalls: sum(input.scores.map((s) => s.usage.toolCalls)),
      casesWithoutUsage: input.scores.filter(
        (s) => s.usage.inputTokens === null || s.usage.outputTokens === null,
      ).length,
    },
    pairs: input.pairs.map((p) => ({
      pair: p.pair,
      bugClass: p.bugClass,
      split: p.heldOut ? 'held-out' : 'dev',
      digest: suiteDigest(halves(p.pair)),
      regressionOk: p.regressionOk,
      cleanOk: p.cleanOk,
      resolved: p.resolved,
    })),
    cases: input.scores.map((s) => ({
      name: s.name,
      pair: byName.get(s.name)?.pair ?? '',
      kind: s.kind,
      ok: s.ok,
      found: s.found,
      missed: s.missed,
      falsePositives: s.falsePositives,
      invalidAnchors: s.invalidAnchors,
      duplicates: s.duplicates,
      rejected: s.rejected,
      complete: s.complete,
      ms: s.ms,
      inputTokens: s.usage.inputTokens,
      outputTokens: s.usage.outputTokens,
      toolCalls: s.usage.toolCalls,
      error: s.error === undefined ? null : errorKinds.has(s.error) ? s.error : 'other',
    })),
  }
}

/** A problem with how the runner was invoked. The message is safe to print as it is. */
export class UsageError extends Error {
  override readonly name = 'UsageError'
}

/**
 * Create the report file before any case runs, so an unusable path fails before a live run spends
 * anything. Refuses to overwrite: reports are records.
 */
export const reserveReport = (path: string) => {
  try {
    writeFileSync(path, '', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    throw new UsageError(
      error instanceof Error && 'code' in error && error.code === 'EEXIST'
        ? 'The report file already exists; choose a new path'
        : 'The report file cannot be created',
    )
  }
}

export const writeReport = (path: string, report: Report) => {
  try {
    writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
  } catch {
    throw new UsageError('The report file cannot be written')
  }
}
