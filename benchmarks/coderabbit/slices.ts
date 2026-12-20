// Manual only. The slice benchmark: put one changed hunk of a development pull request in front of
// Rook's investigator, alone, and check whether it proposes the defect the answer key has there.
// No verification runs and nothing is published. Held-out cases are never read, and fetched code
// is never executed. A full pass takes minutes, so prompt and engine changes can be compared often.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { discoverModelLimits } from '../../apps/server/src/model-metadata'
import { classifyError } from '../../evals/score'
import { investigateSlice, runEffect } from '../../packages/reviewer/src/index'
import type {
  ModelConfig,
  SliceAllowance,
  SliceInvestigation,
} from '../../packages/reviewer/src/index'
import { prepare } from '../../packages/reviewer/src/snapshot'
import { isJsonObject } from '../json'
import { loadModelConfig, redact } from '../model-config'
import { withPublicCommits } from '../public-git'
import type { AnswerItem, BenchmarkCase } from './dataset'
import { dataset, seeded } from './dataset'
import { makeJudge } from './judge'
import { diffSections, excerptsFor, hunkRanges, readDescriptions } from './run'
import type { Excerpt, Judge, RookFinding } from './score'
import { excerptKey, matchPrompt, near, NEAR_LINES } from './score'

/** Seed of the shuffle that picks the unlabeled slices. Changing it changes the slice set. */
export const SLICE_SEED = 20_261_219
/** Longest slice, in head lines. A larger hunk is cut to a window around the commented lines. */
export const MAX_SLICE_LINES = 200
/** Lines a shared slice keeps free on each side of the lines its items are about. */
const SLICE_MARGIN = 20
/** Slices from hunks no comment touched, as a measure of noise. */
export const UNLABELED_SLICES = 10
/** A hunk needs this many added lines to serve as an unlabeled slice. */
export const MIN_UNLABELED_ADDED = 10
/**
 * What one slice may use by default: one round of reads and the answer. Measured on the pinned
 * cases a request for a slice takes 6,000 to 15,000 tokens and a slice about 30,000, so the whole
 * set stays near 2.3 million. The token limit is only a safeguard here: the round limit decides.
 * `--slice-rounds` and `--slice-tokens` give a slice more, up to a group's share of a review.
 */
export const BENCH_ALLOWANCE: SliceAllowance = {
  maxTokens: 60_000,
  maxRequests: 6,
  maxToolCalls: 12,
  wallSeconds: 300,
  maxTurns: 1,
}
/** Hard stop for one invocation when no other is given, in reported tokens, judge included. */
export const SLICE_STOP = 2_500_000
const FETCH_DEPTH = 64
const SET_FILE = join(import.meta.dirname, 'slices-v1.json')
const BASELINE_FILE = join(import.meta.dirname, 'slices-baseline.json')
const FOUND_FILE = join(import.meta.dirname, '../../docs/research/coderabbit-comparison.json')

export type ItemGroup = 'missed' | 'found'

export interface SliceItem {
  /** Answer-key item id. */
  id: string
  /** Whether the full review that the set was built from found the item. */
  group: ItemGroup
}

export interface Slice {
  id: string
  case: string
  path: string
  /** Lines at the pinned head, inclusive. */
  start: number
  end: number
  kind: 'labeled' | 'unlabeled'
  items: Array<SliceItem>
}

export interface Unsliced {
  case: string
  id: string
  group: ItemGroup
  reason: string
}

export interface SliceSet {
  version: 1
  seed: number
  maxLines: number
  slices: Array<Slice>
  /** Development items no slice can show the investigator. */
  unsliced: Array<Unsliced>
}

/** The part of a prepared file the slicing needs. */
export interface SliceSource {
  path: string
  hunks: ReadonlyArray<{
    header: string
    lines: ReadonlyArray<{ kind: 'context' | 'add' | 'del'; newLine?: number }>
  }>
}

type Span = [number, number]

/** Head lines a hunk covers. A hunk of deletions alone sits at the line its header names. */
export const hunkSpan = (hunk: SliceSource['hunks'][number]): Span => {
  const lines = hunk.lines.flatMap((l) => (l.newLine === undefined ? [] : [l.newLine]))
  if (lines.length === 0) {
    const at = Number(/\+(\d+)/.exec(hunk.header)?.[1] ?? 1)
    return [at, at]
  }
  return [lines[0], lines.at(-1) ?? lines[0]]
}

/** At most MAX_SLICE_LINES of `span`, centered on the commented lines. */
const windowOf = ([start, end]: Span, a: Pick<AnswerItem, 'start' | 'end'>, max: number): Span => {
  if (end - start + 1 <= max) {
    return [start, end]
  }
  const mid = Math.floor((a.start + a.end) / 2)
  const from = Math.max(start, Math.min(end - max + 1, mid - Math.floor(max / 2)))
  return [from, from + max - 1]
}

type Draft = Omit<Slice, 'id'>

/**
 * The slices of one development case: for each answer item the changed hunks at its lines, or the
 * nearest within the location rule, cut to a window when large. Items whose slices overlap share
 * one while it stays within the size limit. Also returns the hunks no comment touched.
 */
export function slicesForCase(
  c: Pick<BenchmarkCase, 'id' | 'answers' | 'excluded' | 'unaddressed'>,
  files: ReadonlyArray<SliceSource>,
  found: ReadonlySet<string>,
  max = MAX_SLICE_LINES,
) {
  const unsliced: Array<Unsliced> = []
  const placed: Array<{ a: AnswerItem; group: ItemGroup; hunks: Span }> = []
  for (const a of c.answers) {
    const group: ItemGroup = found.has(a.id) ? 'found' : 'missed'
    const file = files.find((f) => f.path === a.path)
    if (!file) {
      unsliced.push({ case: c.id, id: a.id, group, reason: 'file not among the prepared changes' })
      continue
    }
    const spans = file.hunks.map(hunkSpan)
    const within = (pad: number) =>
      spans.filter(([from, to]) => from <= a.end + pad && to >= a.start - pad)
    const hit = within(0).length ? within(0) : within(NEAR_LINES)
    if (hit.length === 0) {
      unsliced.push({
        case: c.id,
        id: a.id,
        group,
        reason: 'no changed hunk at the commented lines',
      })
      continue
    }
    placed.push({
      a,
      group,
      hunks: [Math.min(...hit.map((s) => s[0])), Math.max(...hit.map((s) => s[1]))],
    })
  }
  placed.sort(
    (x, y) => x.a.path.localeCompare(y.a.path) || x.a.start - y.a.start || x.a.end - y.a.end,
  )
  // Items of one hunk share a slice while the lines they are about, with some room around them,
  // fit one window. `lines` is what the items are about, `hunks` the changed code around them.
  const groups: Array<{ path: string; lines: Span; hunks: Span; items: Array<SliceItem> }> = []
  for (const { a, group, hunks } of placed) {
    const last = groups.at(-1)
    const joined: Span | undefined = last && [last.lines[0], Math.max(last.lines[1], a.end)]
    if (
      last &&
      joined &&
      last.path === a.path &&
      hunks[0] <= last.hunks[1] &&
      (Math.max(last.hunks[1], hunks[1]) - last.hunks[0] + 1 <= max ||
        joined[1] - joined[0] + 1 + 2 * SLICE_MARGIN <= max)
    ) {
      last.lines = joined
      last.hunks = [last.hunks[0], Math.max(last.hunks[1], hunks[1])]
      last.items.push({ id: a.id, group })
    } else {
      groups.push({ path: a.path, lines: [a.start, a.end], hunks, items: [{ id: a.id, group }] })
    }
  }
  const labeled: Array<Draft> = groups.map((g) => {
    const [start, end] = windowOf(g.hunks, { start: g.lines[0], end: g.lines[1] }, max)
    return { case: c.id, path: g.path, start, end, kind: 'labeled', items: g.items }
  })
  const comments = [
    ...c.answers.map((a) => ({ path: a.path, start: a.start, end: a.end })),
    ...[...c.excluded, ...c.unaddressed].map((u) => ({ path: u.path, start: u.line, end: u.line })),
  ]
  const unlabeled: Array<Draft> = []
  for (const file of files) {
    for (const hunk of file.hunks) {
      const [from, last] = hunkSpan(hunk)
      const to = Math.min(last, from + max - 1)
      const added = hunk.lines.filter(
        (l) => l.kind === 'add' && l.newLine !== undefined && l.newLine <= to,
      ).length
      const touched = comments.some(
        (m) => m.path === file.path && m.start <= to + NEAR_LINES && m.end >= from - NEAR_LINES,
      )
      const sliced = labeled.some((s) => s.path === file.path && s.start <= to && s.end >= from)
      if (added >= MIN_UNLABELED_ADDED && !touched && !sliced) {
        unlabeled.push({
          case: c.id,
          path: file.path,
          start: from,
          end: to,
          kind: 'unlabeled',
          items: [],
        })
      }
    }
  }
  return { labeled, unlabeled, unsliced }
}

/**
 * The slice set of the given cases: every labeled slice, and `unlabeled` hunks without a comment,
 * picked one case at a time in a seeded order so no pull request dominates. Held-out cases are
 * refused, never skipped silently.
 */
export function buildSliceSet(
  cases: ReadonlyArray<{ case: BenchmarkCase; files: ReadonlyArray<SliceSource> }>,
  found: ReadonlySet<string>,
  seed = SLICE_SEED,
  unlabeled = UNLABELED_SLICES,
): SliceSet {
  if (cases.some((c) => c.case.heldOut)) {
    throw new Error('Slices are built from development cases only')
  }
  const next = seeded(seed)
  const shuffled = <A>(list: ReadonlyArray<A>) => {
    const out = [...list]
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1))
      ;[out[i], out[j]] = [out[j], out[i]]
    }
    return out
  }
  const slices: Array<Slice> = []
  const unsliced: Array<Unsliced> = []
  const spare = new Map<string, Array<Draft>>()
  for (const { case: c, files } of [...cases].sort((a, b) => a.case.id.localeCompare(b.case.id))) {
    const made = slicesForCase(c, files, found)
    slices.push(...made.labeled.map((d, i) => ({ id: `${c.id}:${i + 1}`, ...d })))
    unsliced.push(...made.unsliced)
    spare.set(c.id, shuffled(made.unlabeled))
  }
  const order = shuffled([...spare.keys()])
  const picked: Array<Draft> = []
  while (picked.length < unlabeled && order.some((id) => spare.get(id)?.length)) {
    for (const id of order) {
      const draft = spare.get(id)?.shift()
      if (draft && picked.length < unlabeled) {
        picked.push(draft)
      }
    }
  }
  const counts = new Map<string, number>()
  for (const d of picked.sort(
    (a, b) => a.case.localeCompare(b.case) || a.path.localeCompare(b.path) || a.start - b.start,
  )) {
    const n = (counts.get(d.case) ?? 0) + 1
    counts.set(d.case, n)
    slices.push({ id: `${d.case}:u${n}`, ...d })
  }
  return { version: 1, seed, maxLines: MAX_SLICE_LINES, slices, unsliced }
}

/** Structural problems of a slice set against the dataset, so a stale or leaking set is noticed. */
export function sliceProblems(set: SliceSet, cases: ReadonlyArray<BenchmarkCase> = dataset) {
  const out: Array<string> = []
  const seen = new Set<string>()
  const items = new Set<string>()
  for (const s of set.slices) {
    const c = cases.find((x) => x.id === s.case)
    if (!c || c.heldOut) {
      out.push(`${s.id}: not a development case`)
      continue
    }
    if (seen.has(s.id)) {
      out.push(`${s.id}: duplicate id`)
    }
    seen.add(s.id)
    if (s.start < 1 || s.end < s.start || s.end - s.start + 1 > set.maxLines) {
      out.push(`${s.id}: bad line range`)
    }
    if ((s.kind === 'unlabeled') !== (s.items.length === 0)) {
      out.push(`${s.id}: kind and items disagree`)
    }
    for (const item of s.items) {
      const a = c.answers.find((x) => x.id === item.id)
      if (!a || a.path !== s.path) {
        out.push(`${s.id}/${item.id}: not an answer item of this file`)
      }
      if (items.has(item.id)) {
        out.push(`${s.id}/${item.id}: item is in two slices`)
      }
      items.add(item.id)
    }
  }
  return out
}

/** Slices named by id, case id or answer item id, then at most `limit`, taken one case at a time. */
export function selectSlices(set: SliceSet, only: ReadonlyArray<string>, limit?: number) {
  const named = only.length
    ? set.slices.filter(
        (s) =>
          only.includes(s.id) || only.includes(s.case) || s.items.some((i) => only.includes(i.id)),
      )
    : set.slices
  if (limit === undefined || limit >= named.length) {
    return named
  }
  const byCase = new Map<string, Array<Slice>>()
  for (const s of named) {
    byCase.set(s.case, [...(byCase.get(s.case) ?? []), s])
  }
  const out: Array<Slice> = []
  for (let i = 0; out.length < limit; i++) {
    for (const list of byCase.values()) {
      if (list[i] && out.length < limit) {
        out.push(list[i])
      }
    }
  }
  return out
}

export type SliceCandidate = SliceInvestigation['candidates'][number]

/** One slice as the runner recorded it. Holds model output and code, so it stays out of the repo. */
export interface SliceRun {
  id: string
  /** `failed`: nothing usable came back because of the provider or the preparation. Run again. */
  state: 'done' | 'failed'
  error?: string
  stopped?: string
  candidates: Array<SliceCandidate>
  setAside: Array<{ title: string; reason: string }>
  reads: Array<string>
  requests: number
  toolCalls: number
  inputTokens: number
  outputTokens: number
  ms: number
  /** Head line ranges of every hunk of the slice's file, for the location rule. */
  hunks: Array<[number, number]>
  excerpts: Record<string, Excerpt>
}

export interface RawSlices {
  version: 1
  allowance: SliceAllowance
  /** Whether the investigator got the pull request descriptions. */
  descriptions: boolean
  /** Wall time of every invocation that added rows, fetches included. */
  wallMs: number
  judge: { requests: number; inputTokens: number; outputTokens: number }
  /** Tokens of failed attempts that a later invocation ran again. Spent, so still counted. */
  repeated?: number
  rows: Array<SliceRun>
}

export const tokensOf = (raw: Pick<RawSlices, 'rows' | 'judge' | 'repeated'>) => ({
  investigation:
    (raw.repeated ?? 0) + raw.rows.reduce((n, r) => n + r.inputTokens + r.outputTokens, 0),
  judge: raw.judge.inputTokens + raw.judge.outputTokens,
})

/**
 * Whether another slice may start. Every running slice is counted at its full allowance, so the
 * stop holds however the running ones end. `wait` while running slices may still free room.
 */
export const admit = (used: number, running: number, perSlice: number, stop: number) =>
  used + (running + 1) * perSlice <= stop ? 'start' : running > 0 ? 'wait' : 'stop'

/** Investigate one slice in a repository that holds both commits. Never throws. */
export async function runSlice(
  cwd: string,
  c: Pick<BenchmarkCase, 'base' | 'head' | 'title' | 'answers'>,
  slice: Slice,
  options: {
    model: ModelConfig
    allowance: SliceAllowance
    description?: string
    /** The prepared change's unified diff, for the location rule and the judge's excerpts. */
    unifiedDiff: string
  },
): Promise<SliceRun> {
  const sections = diffSections(options.unifiedDiff)
  const section = sections.get(slice.path)
  const places = slice.items.flatMap((i) => {
    const a = c.answers.find((x) => x.id === i.id)
    return a ? [{ path: a.path, line: a.end }] : []
  })
  const base = {
    id: slice.id,
    hunks: section ? hunkRanges(section) : [],
    excerpts: excerptsFor(cwd, c.head, sections, places),
  }
  const started = Date.now()
  try {
    const r = await runEffect(
      investigateSlice(
        {
          cwd,
          base: c.base,
          head: c.head,
          title: c.title,
          ...(options.description ? { description: options.description } : null),
          model: options.model,
        },
        slice,
        options.allowance,
      ),
    )
    return {
      ...base,
      // A provider failure says nothing about the investigator. Anything else is its result.
      state: r.error !== undefined && r.stopped === 'provider' ? 'failed' : 'done',
      ...(r.error === undefined ? null : { error: 'the conversation failed' }),
      ...(r.stopped ? { stopped: r.stopped } : null),
      candidates: r.candidates,
      setAside: r.setAside,
      reads: r.reads,
      requests: r.requests,
      toolCalls: r.toolCalls,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      ms: r.ms,
    }
  } catch (error) {
    return {
      ...base,
      state: 'failed',
      error: classifyError(error),
      candidates: [],
      setAside: [],
      reads: [],
      requests: 0,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      ms: Date.now() - started,
    }
  }
}

const findingOf = (c: SliceCandidate): RookFinding => ({
  path: c.path,
  line: c.line,
  title: c.title,
  severity: c.severity,
  explanation: c.explanation,
  failureScenario: `${c.trigger.trim()} ${c.consequence.trim()}`.trim(),
})

/** Stable name of a candidate's text and place. Equal candidates of two runs share a verdict. */
export const candidateHash = (c: SliceCandidate) => {
  const f = findingOf(c)
  return createHash('sha256')
    .update(JSON.stringify([f.path, f.line, f.title, f.explanation, f.failureScenario]))
    .digest('hex')
    .slice(0, 32)
}

/** Judge verdicts by `<candidate hash>:<item id>`. Holds model text, so it stays out of the repo. */
export interface JudgeCache {
  version: 1
  verdicts: Record<string, { same: boolean; reason: string }>
}

export interface SliceScore {
  id: string
  case: string
  kind: Slice['kind']
  state: SliceRun['state'] | 'not-run'
  stopped?: string
  /** Candidates that passed screening. */
  candidates: number
  setAside: number
  requests: number
  toolCalls: number
  tokens: number
  ms: number
  items: Array<{ id: string; group: ItemGroup; proposed: boolean; nearby: number }>
}

export interface SliceReport {
  schema: 1
  generated: string
  allowance: SliceAllowance
  descriptions: boolean
  wallMs: number
  tokens: { investigation: number; judge: number }
  judge: { asked: number; cached: number; unparsed: number }
  slices: Array<SliceScore>
}

const pooled = async <A, B>(items: ReadonlyArray<A>, parallel: number, f: (a: A) => Promise<B>) => {
  const out = Array.from<B>({ length: items.length })
  let at = 0
  const worker = async () => {
    for (let i = at++; i < items.length; i = at++) {
      out[i] = await f(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(parallel, items.length)) }, worker))
  return out
}

/**
 * Score the selected slices. An item counts as proposed when a screened candidate of its slice is
 * at the same place by the comparison's location rule and the judge says it is the same defect.
 * Verdicts are cached by candidate text and item, so equal pairs are judged once across runs.
 */
export async function scoreSlices(
  slices: ReadonlyArray<Slice>,
  rows: ReadonlyArray<SliceRun>,
  cases: ReadonlyArray<Pick<BenchmarkCase, 'id' | 'answers'>>,
  judge: Pick<Judge, 'match'>,
  cache: JudgeCache,
  parallel = 8,
) {
  const stats = { asked: 0, cached: 0, unparsed: 0 }
  const pairs: Array<{
    key: string
    answer: AnswerItem
    candidate: SliceCandidate
    row: SliceRun
  }> = []
  const nearby = new Map<string, Array<string>>()
  for (const slice of slices) {
    const row = rows.find((r) => r.id === slice.id)
    for (const item of slice.items) {
      const answer = cases.find((c) => c.id === slice.case)?.answers.find((a) => a.id === item.id)
      const keys: Array<string> = []
      for (const candidate of answer && row ? row.candidates : []) {
        if (answer && row && near(candidate, answer, { [slice.path]: row.hunks })) {
          const key = `${candidateHash(candidate)}:${item.id}`
          keys.push(key)
          if (!pairs.some((p) => p.key === key)) {
            pairs.push({ key, answer, candidate, row })
          }
        }
      }
      nearby.set(`${slice.id}/${item.id}`, keys)
    }
  }
  await pooled(pairs, parallel, async ({ key, answer, candidate, row }) => {
    if (cache.verdicts[key]) {
      stats.cached++
      return
    }
    stats.asked++
    // The order coin comes from the pair itself, so it is the same whenever the pair is judged.
    const flip =
      Number.parseInt(createHash('sha256').update(key).digest('hex').slice(0, 2), 16) % 2 === 1
    const verdict = await judge.match(
      matchPrompt(
        answer,
        findingOf(candidate),
        row.excerpts[excerptKey(answer.path, answer.end)],
        flip,
      ),
    )
    if (verdict) {
      cache.verdicts[key] = verdict
    } else {
      stats.unparsed++
    }
  })
  const scores: Array<SliceScore> = slices.map((slice) => {
    const row = rows.find((r) => r.id === slice.id)
    return {
      id: slice.id,
      case: slice.case,
      kind: slice.kind,
      state: row?.state ?? 'not-run',
      ...(row?.stopped ? { stopped: row.stopped } : null),
      candidates: row?.candidates.length ?? 0,
      setAside: row?.setAside.length ?? 0,
      requests: row?.requests ?? 0,
      toolCalls: row?.toolCalls ?? 0,
      tokens: (row?.inputTokens ?? 0) + (row?.outputTokens ?? 0),
      ms: row?.ms ?? 0,
      items: slice.items.map((item) => {
        const keys = nearby.get(`${slice.id}/${item.id}`) ?? []
        return {
          id: item.id,
          group: item.group,
          proposed: keys.some((k) => cache.verdicts[k]?.same === true),
          nearby: keys.length,
        }
      }),
    }
  })
  return { scores, stats }
}

const share = (n: number, total: number) => ({
  n,
  total,
  rate: total ? Math.round((n / total) * 1000) / 1000 : null,
})

/** Totals of one report over the slices that ran. */
export function summarizeSlices(report: Pick<SliceReport, 'slices' | 'tokens' | 'wallMs'>) {
  const ran = report.slices.filter((s) => s.state === 'done')
  const items = ran.flatMap((s) => s.items)
  const group = (g: ItemGroup) =>
    share(
      items.filter((i) => i.group === g && i.proposed).length,
      items.filter((i) => i.group === g).length,
    )
  const unlabeled = ran.filter((s) => s.kind === 'unlabeled')
  const candidates = ran.reduce((n, s) => n + s.candidates, 0)
  return {
    slices: report.slices.length,
    ran: ran.length,
    failed: report.slices.filter((s) => s.state === 'failed').length,
    notRun: report.slices.filter((s) => s.state === 'not-run').length,
    missed: group('missed'),
    found: group('found'),
    candidates,
    candidatesPerSlice: ran.length ? Math.round((candidates / ran.length) * 100) / 100 : null,
    unlabeled: {
      slices: unlabeled.length,
      proposals: unlabeled.reduce((n, s) => n + s.candidates, 0),
      slicesWithProposals: unlabeled.filter((s) => s.candidates > 0).length,
    },
    tokens: report.tokens.investigation + report.tokens.judge,
    investigationTokens: report.tokens.investigation,
    judgeTokens: report.tokens.judge,
    wallSeconds: Math.round(report.wallMs / 1000),
    sliceSeconds: Math.round(ran.reduce((n, s) => n + s.ms, 0) / 1000),
  }
}

type Brief = Pick<SliceReport, 'slices' | 'tokens' | 'wallMs'>

/**
 * A run against a baseline, over the slices that ran in both. Gained items are proposed in the run
 * and not in the baseline, lost items the other way round. Between two runs of the same code the
 * two lists together are the run-to-run noise.
 */
export function compareSlices(baseline: Brief, run: Brief) {
  const done = (r: Brief) => new Set(r.slices.filter((s) => s.state === 'done').map((s) => s.id))
  const inBase = done(baseline)
  const inRun = done(run)
  const paired = (r: Brief): Brief => ({
    ...r,
    slices: r.slices.filter((s) => inBase.has(s.id) && inRun.has(s.id)),
  })
  const before = paired(baseline)
  const after = paired(run)
  const was = new Map(before.slices.flatMap((s) => s.items.map((i) => [i.id, i.proposed])))
  const moved = (group: ItemGroup, gained: boolean) =>
    after.slices
      .flatMap((s) => s.items)
      .filter((i) => i.group === group && i.proposed === gained && was.get(i.id) === !gained)
      .map((i) => i.id)
      .sort()
  return {
    pairedSlices: after.slices.length,
    unpaired: {
      baselineOnly: [...inBase].filter((id) => !inRun.has(id)).length,
      runOnly: [...inRun].filter((id) => !inBase.has(id)).length,
    },
    baseline: summarizeSlices(before),
    run: summarizeSlices(after),
    missed: { gained: moved('missed', true), lost: moved('missed', false) },
    found: { gained: moved('found', true), lost: moved('found', false) },
  }
}

const part = (s: { n: number; total: number }) => `${s.n}/${s.total}`
const list = (ids: ReadonlyArray<string>) => (ids.length ? ids.join(', ') : 'none')

/** The comparison as a short plain-text table. */
export function formatComparison(c: ReturnType<typeof compareSlices>) {
  const rows: Array<[string, string | number | null, string | number | null]> = [
    ['', 'baseline', 'run'],
    ['missed items proposed', part(c.baseline.missed), part(c.run.missed)],
    ['found items proposed', part(c.baseline.found), part(c.run.found)],
    ['candidates per slice', c.baseline.candidatesPerSlice, c.run.candidatesPerSlice],
    ['proposals on unlabeled slices', c.baseline.unlabeled.proposals, c.run.unlabeled.proposals],
    ['tokens', c.baseline.tokens, c.run.tokens],
    ['wall time (s)', c.baseline.wallSeconds, c.run.wallSeconds],
  ]
  const width = [0, 1, 2].map((i) => Math.max(...rows.map((r) => String(r[i] ?? '-').length)))
  return [
    `Slices that ran in both: ${c.pairedSlices}${c.unpaired.baselineOnly + c.unpaired.runOnly ? ` (left out: ${c.unpaired.baselineOnly} only in the baseline, ${c.unpaired.runOnly} only in the run)` : ''}`,
    ...rows.map((r) =>
      [0, 1, 2].map((i) => String(r[i] ?? '-')[i ? 'padStart' : 'padEnd'](width[i])).join('  '),
    ),
    `missed group gained: ${list(c.missed.gained)}`,
    `missed group lost: ${list(c.missed.lost)}`,
    `found group gained: ${list(c.found.gained)}`,
    `found group lost: ${list(c.found.lost)}`,
  ].join('\n')
}

const log = (text: string) => process.stderr.write(`${text}\n`)

const isSliceSet = (value: unknown): value is SliceSet =>
  isJsonObject(value) && value.version === 1 && Array.isArray(value.slices)
const isRaw = (value: unknown): value is RawSlices =>
  isJsonObject(value) && value.version === 1 && Array.isArray(value.rows)
const isReport = (value: unknown): value is SliceReport =>
  isJsonObject(value) && value.schema === 1 && Array.isArray(value.slices)
const isCache = (value: unknown): value is JudgeCache =>
  isJsonObject(value) && value.version === 1 && isJsonObject(value.verdicts)

const readJson = async <A>(file: string, is: (value: unknown) => value is A, what: string) => {
  const value: unknown = JSON.parse(await readFile(file, 'utf8'))
  if (!is(value)) {
    throw new Error(`${what} has an unknown format`)
  }
  return value
}

const loadSet = async () => {
  const set = await readJson(SET_FILE, isSliceSet, 'The slice set')
  const issues = sliceProblems(set)
  if (issues.length) {
    throw new Error(`Invalid slice set: ${issues.join('; ')}`)
  }
  return set
}

/** Development answer ids the full review of the checked-in comparison found. */
const foundIds = async () => {
  const report: unknown = JSON.parse(await readFile(FOUND_FILE, 'utf8'))
  const cases = isJsonObject(report) && Array.isArray(report.cases) ? report.cases : []
  const ids = new Set<string>()
  for (const c of cases) {
    for (const a of isJsonObject(c) && Array.isArray(c.answers) ? c.answers : []) {
      if (isJsonObject(a) && a.found === true && typeof a.id === 'string') {
        ids.add(a.id)
      }
    }
  }
  return ids
}

/** Fetch every development case and write the slice set. Needs the network but no model. */
async function build(outFile: string) {
  const found = await foundIds()
  const cases = []
  for (const c of dataset.filter((x) => !x.heldOut)) {
    const files = await withPublicCommits(
      { repo: c.repo, commits: [c.head, c.base], depth: FETCH_DEPTH },
      async (cwd) => (await runEffect(prepare({ cwd, base: c.base, head: c.head }))).files,
    )
    cases.push({ case: c, files })
    log(`${c.id}: ${files.length} files`)
  }
  const set = buildSliceSet(cases, found)
  await writeFile(outFile, `${JSON.stringify(set, null, 1)}\n`)
  const items = set.slices.flatMap((s) => s.items)
  log(
    `${set.slices.length} slices: ${items.filter((i) => i.group === 'missed').length} missed items, ${items.filter((i) => i.group === 'found').length} found items, ${set.slices.filter((s) => s.kind === 'unlabeled').length} unlabeled, ${set.unsliced.length} items without a slice`,
  )
}

/** Token totals of every run that shares a ledger file, by raw file name. */
interface Ledger {
  version: 1
  runs: Record<string, { investigation: number; judge: number }>
}
const isLedger = (value: unknown): value is Ledger =>
  isJsonObject(value) && value.version === 1 && isJsonObject(value.runs)

const makeLedger = async (file: string, name: string) => {
  const read = async (): Promise<Ledger> =>
    existsSync(file) ? readJson(file, isLedger, 'The ledger') : { version: 1, runs: {} }
  const first = await read()
  let others = Object.entries(first.runs).reduce(
    (n, [key, t]) => n + (key === name ? 0 : t.investigation + t.judge),
    0,
  )
  return {
    others: () => others,
    /** Record this run's totals, keeping what other runs wrote meanwhile. */
    write: async (mine: Ledger['runs'][string]) => {
      const now = await read()
      now.runs[name] = mine
      others = Object.entries(now.runs).reduce(
        (n, [key, t]) => n + (key === name ? 0 : t.investigation + t.judge),
        0,
      )
      await writeFile(file, `${JSON.stringify(now, null, 1)}\n`)
    },
  }
}

interface RunFlags {
  rawFile: string
  model: ModelConfig
  selected: ReadonlyArray<Slice>
  parallel: number
  stop: number
  allowance: SliceAllowance
  descriptions: Record<string, string> | undefined
  ledgerFile: string
}

const emptyRaw = (allowance: SliceAllowance, descriptions: boolean): RawSlices => ({
  version: 1,
  allowance,
  descriptions,
  wallMs: 0,
  judge: { requests: 0, inputTokens: 0, outputTokens: 0 },
  rows: [],
})

const sameAllowance = (a: SliceAllowance, b: SliceAllowance) =>
  a.maxTokens === b.maxTokens &&
  a.maxRequests === b.maxRequests &&
  a.maxToolCalls === b.maxToolCalls &&
  a.wallSeconds === b.wallSeconds &&
  a.maxTurns === b.maxTurns

async function investigate(flags: RunFlags) {
  const { rawFile, model, selected, parallel, stop, allowance } = flags
  const raw = existsSync(rawFile)
    ? await readJson(rawFile, isRaw, 'The raw results file')
    : emptyRaw(allowance, flags.descriptions !== undefined)
  if (
    ('variant' in raw && raw.variant !== 'control') ||
    !sameAllowance(raw.allowance, allowance) ||
    raw.descriptions !== (flags.descriptions !== undefined)
  ) {
    throw new Error(
      'Use a fresh raw file for different limits, descriptions or retired experiments.',
    )
  }
  const ledger = await makeLedger(flags.ledgerFile, basename(rawFile))
  const used = () => {
    const t = tokensOf(raw)
    return ledger.others() + t.investigation + t.judge
  }
  // The server records what the endpoint reports about the model when a provider is tested.
  const detected = await discoverModelLimits(globalThis.fetch, model)
  const configured: ModelConfig = detected ? { ...model, detectedLimits: detected } : model
  const todo = selected.filter((s) => !raw.rows.some((r) => r.id === s.id && r.state === 'done'))
  const started = Date.now()
  let running = 0
  let halted = false
  const waiting: Array<() => void> = []
  const wake = () => {
    for (const w of waiting.splice(0)) {
      w()
    }
  }
  const enter = async () => {
    for (;;) {
      if (halted) {
        return false
      }
      if (running < parallel) {
        const decision = admit(used(), running, allowance.maxTokens, stop)
        if (decision === 'start') {
          running++
          return true
        }
        if (decision === 'stop') {
          halted = true
          wake()
          return false
        }
      }
      await new Promise<void>((resolve) => {
        waiting.push(resolve)
      })
    }
  }
  let saving: Promise<void> = Promise.resolve()
  const save = () => {
    saving = saving.then(async () => {
      await writeFile(rawFile, redact(JSON.stringify(raw, null, 1), model))
      await ledger.write(tokensOf(raw))
    })
    return saving
  }
  const baseWall = raw.wallMs
  const byCase = new Map<string, Array<Slice>>()
  for (const s of todo) {
    byCase.set(s.case, [...(byCase.get(s.case) ?? []), s])
  }
  await Promise.all(
    [...byCase].map(async ([id, slices]) => {
      const c = dataset.find((x) => x.id === id)
      if (!c || c.heldOut) {
        throw new Error(`${id} is not a development case`)
      }
      try {
        await withPublicCommits(
          { repo: c.repo, commits: [c.head, c.base], depth: FETCH_DEPTH },
          async (cwd) => {
            const snap = await runEffect(prepare({ cwd, base: c.base, head: c.head }))
            if (snap.mergeBase !== c.base || snap.head !== c.head) {
              throw new Error('The pinned base is not the merge base of the pinned head')
            }
            await Promise.all(
              slices.map(async (slice) => {
                if (!(await enter())) {
                  return
                }
                try {
                  const description = flags.descriptions?.[c.id]
                  const row = await runSlice(cwd, c, slice, {
                    model: configured,
                    allowance,
                    unifiedDiff: snap.unifiedDiff,
                    ...(description ? { description } : null),
                  })
                  const earlier = raw.rows.find((r) => r.id === slice.id)
                  raw.repeated =
                    (raw.repeated ?? 0) + (earlier ? earlier.inputTokens + earlier.outputTokens : 0)
                  raw.rows = [...raw.rows.filter((r) => r.id !== slice.id), row]
                  raw.wallMs = baseWall + (Date.now() - started)
                  await save()
                  log(
                    `${slice.id}: ${row.state}${row.error ? ` (${row.error})` : ''}${row.stopped ? ` [${row.stopped}]` : ''}, ${row.candidates.length} candidates, ${row.inputTokens + row.outputTokens} tokens, ${Math.round(row.ms / 1000)} s, ledger ${used()} of ${stop}`,
                  )
                } finally {
                  running--
                  wake()
                }
              }),
            )
          },
        )
      } catch (error) {
        log(`${id}: failed (${classifyError(error)})`)
        process.exitCode = 1
      }
    }),
  )
  raw.wallMs = baseWall + (Date.now() - started)
  await save()
  if (halted) {
    log(`Hard stop: ledger at ${used()} of ${stop} tokens. Slices left were not run.`)
    process.exitCode = 1
  }
  return raw
}

async function score(
  flags: Pick<RunFlags, 'rawFile' | 'model' | 'selected' | 'stop' | 'parallel' | 'ledgerFile'> & {
    reportFile: string
    cacheFile: string
  },
) {
  const { rawFile, model } = flags
  const raw = await readJson(rawFile, isRaw, 'The raw results file')
  const cache: JudgeCache = existsSync(flags.cacheFile)
    ? await readJson(flags.cacheFile, isCache, 'The judge cache')
    : { version: 1, verdicts: {} }
  const ledger = await makeLedger(flags.ledgerFile, basename(rawFile))
  const before = tokensOf(raw)
  const { judge, usage } = makeJudge(model)
  const guarded: Pick<Judge, 'match'> = {
    match: (m) => {
      const spent =
        ledger.others() +
        before.investigation +
        before.judge +
        usage.inputTokens +
        usage.outputTokens
      if (spent >= flags.stop) {
        throw new Error('Hard stop reached while judging')
      }
      return judge.match(m)
    },
  }
  let failure: unknown
  let result: Awaited<ReturnType<typeof scoreSlices>> | undefined
  try {
    result = await scoreSlices(flags.selected, raw.rows, dataset, guarded, cache, flags.parallel)
  } catch (error) {
    failure = error
  }
  // Keep what was judged and what it cost, also when judging stopped part way.
  raw.judge = {
    requests: raw.judge.requests + usage.requests,
    inputTokens: raw.judge.inputTokens + usage.inputTokens,
    outputTokens: raw.judge.outputTokens + usage.outputTokens,
  }
  await writeFile(rawFile, redact(JSON.stringify(raw, null, 1), model))
  await writeFile(flags.cacheFile, redact(`${JSON.stringify(cache, null, 1)}\n`, model))
  await ledger.write(tokensOf(raw))
  if (!result) {
    throw failure
  }
  const report: SliceReport = {
    schema: 1,
    generated: new Date().toISOString().slice(0, 10),
    allowance: raw.allowance,
    descriptions: raw.descriptions,
    wallMs: raw.wallMs,
    tokens: tokensOf(raw),
    judge: result.stats,
    slices: result.scores,
  }
  await writeFile(flags.reportFile, `${redact(JSON.stringify(report, null, 1), model)}\n`)
  return report
}

const flag = (args: ReadonlyArray<string>, name: string) => {
  const i = args.indexOf(name)
  const value = i >= 0 ? args[i + 1] : undefined
  if (i >= 0 && (!value || value.startsWith('--'))) {
    throw new Error(`${name} needs a value`)
  }
  return value
}

const count = (args: ReadonlyArray<string>, name: string, fallback: number) => {
  const value = flag(args, name)
  const n = value === undefined ? fallback : Number(value)
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${name} needs a positive whole number`)
  }
  return n
}

const USAGE =
  'Usage: slices.ts build [--out <set.json>] | run --config <file> --raw <raw.json> [--report <report.json>] [--baseline <report.json>] [--parallel n] [--stop-tokens n] [--ledger <file>] [--judge-cache <file>] [--descriptions <file>] [--only id,...] [--limit n] [--slice-rounds n] [--slice-tokens n] [--no-score] | score --config <file> --raw <raw.json> [--report <report.json>] | compare --report <report.json> [--baseline <report.json>] [--out <file>]'

async function main() {
  const [command, ...args] = process.argv.slice(2)
  // Old experiment commands must not accidentally spend quota on a control run.
  if (args.some((arg) => arg === '--experiment' || arg.startsWith('--experiment='))) {
    throw new Error('The language and research experiments have been retired.')
  }
  if (command === 'build') {
    return build(flag(args, '--out') ?? SET_FILE)
  }
  const baselineFile = flag(args, '--baseline') ?? BASELINE_FILE
  const showComparison = async (report: SliceReport, outFile?: string) => {
    if (!existsSync(baselineFile)) {
      process.stdout.write(`${JSON.stringify(summarizeSlices(report), null, 2)}\n`)
      return
    }
    const baseline = await readJson(baselineFile, isReport, 'The baseline')
    if (
      !sameAllowance(baseline.allowance, report.allowance) ||
      baseline.descriptions !== report.descriptions
    ) {
      log(
        'Note: the baseline was made with other limits or descriptions, so the runs are not like for like.',
      )
    }
    const comparison = compareSlices(baseline, report)
    process.stdout.write(`${formatComparison(comparison)}\n`)
    if (outFile) {
      await writeFile(outFile, `${JSON.stringify(comparison, null, 1)}\n`)
    }
  }
  if (command === 'compare') {
    const reportFile = flag(args, '--report')
    if (!reportFile) {
      throw new Error('--report is required')
    }
    return showComparison(await readJson(reportFile, isReport, 'The report'), flag(args, '--out'))
  }
  if (command !== 'run' && command !== 'score') {
    throw new Error(USAGE)
  }
  const rawFile = flag(args, '--raw')
  if (!rawFile) {
    throw new Error('--raw is required')
  }
  const set = await loadSet()
  const only = (flag(args, '--only') ?? '').split(',').filter(Boolean)
  const limit = flag(args, '--limit') === undefined ? undefined : count(args, '--limit', 1)
  const selected = selectSlices(set, only, limit)
  if (selected.length === 0) {
    throw new Error('No slice matches --only')
  }
  const model = await loadModelConfig(flag(args, '--config'))
  await mkdir(dirname(rawFile), { recursive: true })
  const common = {
    rawFile,
    model,
    selected,
    parallel: Math.min(16, count(args, '--parallel', 8)),
    stop: count(args, '--stop-tokens', SLICE_STOP),
    ledgerFile: flag(args, '--ledger') ?? join(dirname(rawFile), 'ledger.json'),
  }
  const scoring = {
    ...common,
    reportFile: flag(args, '--report') ?? rawFile.replace(/(\.json)?$/, '.report.json'),
    cacheFile: flag(args, '--judge-cache') ?? join(dirname(rawFile), 'judge-cache.json'),
  }
  if (command === 'run') {
    const descriptionsFile = flag(args, '--descriptions')
    await investigate({
      ...common,
      allowance: {
        ...BENCH_ALLOWANCE,
        maxTokens: count(args, '--slice-tokens', BENCH_ALLOWANCE.maxTokens),
        maxTurns: count(args, '--slice-rounds', BENCH_ALLOWANCE.maxTurns),
      },
      descriptions: descriptionsFile ? await readDescriptions(descriptionsFile) : undefined,
    })
    if (args.includes('--no-score')) {
      return
    }
  }
  const report = await score(scoring)
  log(`Report written to ${scoring.reportFile}`)
  return showComparison(report, flag(args, '--out'))
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    // Our own messages name settings, never values. Provider errors are reduced to a class.
    const own = error instanceof Error && !/https?:\/\//.test(error.message)
    log(own ? error.message : `Failed (${classifyError(error)})`)
    process.exitCode = 1
  })
}
