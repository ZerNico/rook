// Manual only. Review pinned public pull requests with Rook exactly as the server would, then score
// the findings against CodeRabbit comments the authors addressed. The reviewer never sees the
// answer key, the comments or later commits. With --descriptions it gets each PR description as it
// read when CodeRabbit reviewed, as the server would at that time. Fetched code is never executed.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { discoverModelLimits } from '../../apps/server/src/model-metadata'
import { classifyError } from '../../evals/score'
import { parseUnifiedDiff } from '../../packages/github/src/diff'
import {
  adaptiveKeys,
  defaultBudget,
  reviewWith,
  runEffect,
} from '../../packages/reviewer/src/index'
import type { Budget, ModelConfig } from '../../packages/reviewer/src/index'
import { prepare } from '../../packages/reviewer/src/snapshot'
import { isJsonObject } from '../json'
import type { Json, JsonObject } from '../json'
import { loadModelConfig, redact } from '../model-config'
import { isFetchError, withPublicCommits } from '../public-git'
import type { BenchmarkCase } from './dataset'
import { dataset, FRESH_SEED, problems, SPLIT_SEED } from './dataset'
import { makeJudge } from './judge'
import type { CaseRun, Excerpt } from './score'
import { excerptKey, scoreCase, summarize } from './score'

/** Stop starting work at this charge, including estimates for missing review usage. */
export const TOKEN_STOP = 40_000_000
/** History fetched below each pinned commit. Every case's head is far fewer commits ahead. */
const FETCH_DEPTH = 64
const EXCERPT_RADIUS = 25
const DIFF_RADIUS = 40
const MAX_DIFF_CHARS = 6000

/** The limits the server uses when no operator has changed them: every one adaptive. */
export const serverBudget = (): Pick<
  Budget,
  'wallSeconds' | 'maxRequests' | 'maxToolCalls' | 'maxFindings' | 'maxFiles' | 'maxTokens'
> => ({
  wallSeconds: defaultBudget.wallSeconds,
  maxRequests: defaultBudget.maxRequests,
  maxToolCalls: defaultBudget.maxToolCalls,
  maxFindings: defaultBudget.maxFindings,
  maxFiles: defaultBudget.maxFiles,
  maxTokens: defaultBudget.maxTokens,
})

const git = (cwd: string, ...args: Array<string>) =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 << 20,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  })

/** Split a unified diff into file sections keyed by new path. */
export const diffSections = (unified: string) => {
  const sections = new Map<string, string>()
  for (const part of unified.split(/^(?=diff --git )/m)) {
    const path = part.match(/^\+\+\+ b\/(.+)$/m)?.[1]
    if (path) {
      sections.set(path, part)
    }
  }
  return sections
}

/** Head line ranges of every hunk in one file section. */
export const hunkRanges = (section: string): Array<[number, number]> =>
  [...section.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => {
    const start = Number(m[1])
    const count = m[2] === undefined ? 1 : Number(m[2])
    return [start, start + Math.max(count, 1) - 1]
  })

/** Hunks of a file section that come near a head line, capped in size. */
export const nearbyDiff = (section: string, line: number) => {
  const [header, ...hunks] = section.split(/^(?=@@ )/m)
  const kept = hunks.filter((h) => {
    const [range] = hunkRanges(h)
    return range && range[0] <= line + DIFF_RADIUS && range[1] >= line - DIFF_RADIUS
  })
  const text = [
    header
      .split('\n')
      .filter((l) => /^(---|\+\+\+) /.test(l))
      .join('\n'),
    ...kept,
  ]
    .join('\n')
    .slice(0, MAX_DIFF_CHARS)
  return text
}

const numbered = (text: string, line: number) => {
  const lines = text.split('\n')
  const from = Math.max(1, line - EXCERPT_RADIUS)
  const to = Math.min(lines.length, line + EXCERPT_RADIUS)
  return lines
    .slice(from - 1, to)
    .map((l, i) => `${String(from + i).padStart(6)}  ${l}`)
    .join('\n')
}

/** Excerpts for the judge, read from the pinned head. Missing files give no excerpt. */
export const excerptsFor = (
  cwd: string,
  head: string,
  sections: ReadonlyMap<string, string>,
  places: ReadonlyArray<{ path: string; line: number }>,
) => {
  const out: Record<string, Excerpt> = {}
  const files = new Map<string, string | undefined>()
  for (const { path, line } of places) {
    if (!files.has(path)) {
      try {
        files.set(path, git(cwd, 'show', `${head}:${path}`))
      } catch {
        files.set(path, undefined)
      }
    }
    const text = files.get(path)
    if (text === undefined) {
      continue
    }
    const section = sections.get(path)
    out[excerptKey(path, line)] = {
      head: numbered(text, line),
      diff: section ? nearbyDiff(section, line) : '',
    }
  }
  return out
}

/** One version of a PR description from GitHub's edit history. */
export interface DescriptionEdit {
  editedAt: string
  text: string
}

/**
 * The description as it read at `at`: the last edit made by then. Without history the current
 * body is the only version. When every edit is later, the earliest one is the closest to `at`.
 */
export const descriptionAt = (
  body: string,
  edits: ReadonlyArray<DescriptionEdit>,
  at: string,
): string => {
  if (!edits.length) {
    return body
  }
  const sorted = [...edits].sort((a, b) => a.editedAt.localeCompare(b.editedAt))
  return (sorted.findLast((e) => e.editedAt <= at) ?? sorted[0]).text
}

export interface ReviewOptions {
  model: ModelConfig
  /** The PR description as it read at the reviewed head, untrusted. */
  description?: string
  /** Token ceiling for this case, the default unless the run is near its hard stop. */
  maxTokens?: number
  signal?: AbortSignal
}

/** Review one case in a repository that already holds both commits. */
export async function reviewCase(
  cwd: string,
  c: Pick<BenchmarkCase, 'id' | 'base' | 'head' | 'title' | 'answers'>,
  options: ReviewOptions,
): Promise<CaseRun> {
  const context = await runEffect(prepare({ cwd, base: c.base, head: c.head }))
  if (context.mergeBase !== c.base || context.head !== c.head) {
    throw new Error('The pinned base is not the merge base of the pinned head')
  }
  const publishable = parseUnifiedDiff(context.unifiedDiff)
  const anchorable = c.answers
    .filter((a) => {
      const file = context.files.find((f) => f.path === a.path)
      for (let line = a.start; line <= a.end; line++) {
        if (file?.added.has(line) && publishable.get(a.path)?.has(line)) {
          return true
        }
      }
      return false
    })
    .map((a) => a.id)
  const sections = diffSections(context.unifiedDiff)
  const hunks = Object.fromEntries([...sections].map(([path, s]) => [path, hunkRanges(s)]))
  const budget = { ...serverBudget(), maxTokens: options.maxTokens ?? defaultBudget.maxTokens }
  const reads = new Set<string>()
  const started = Date.now()
  const base: Omit<CaseRun, 'state' | 'ms'> = {
    id: c.id,
    fetchMs: 0,
    maxTokens: budget.maxTokens,
    requests: 0,
    toolCalls: 0,
    inputTokens: null,
    outputTokens: null,
    stops: [],
    findings: [],
    rejected: [],
    skipped: context.skipped.map((s) => ({ path: s.path, reason: s.reason })),
    reads: [],
    anchorable,
    reviewable: context.files.map((f) => f.path),
    hunks,
    excerpts: {},
  }
  try {
    const result = await runEffect(
      reviewWith(
        {
          cwd,
          base: c.base,
          head: c.head,
          title: c.title,
          ...(options.description ? { description: options.description } : null),
          model: options.model,
          onProgress: (p) => {
            if (p.tool && p.path) {
              reads.add(p.path)
            }
          },
        },
        {
          budget,
          adaptive: adaptiveKeys,
          onUsage: (usage, charged, requests) => {
            base.requests = requests
            base.toolCalls = usage.toolCalls
            base.inputTokens = usage.inputTokens ?? usage.reported?.inputTokens ?? null
            base.outputTokens = usage.outputTokens ?? usage.reported?.outputTokens ?? null
            if (usage.inputTokens === null || usage.outputTokens === null) {
              base.missingRequests = usage.reported?.missingRequests ?? requests
              base.estimatedTokens = Math.max(
                0,
                charged - (base.inputTokens ?? 0) - (base.outputTokens ?? 0),
              )
            }
          },
        },
      ),
      options.signal,
    )
    const ms = Date.now() - started
    const findings = result.findings.map(
      ({ path, line, title, severity, explanation, failureScenario, triggerCorrected }) => ({
        path,
        line,
        title,
        severity,
        explanation,
        failureScenario,
        ...(triggerCorrected ? { triggerCorrected } : null),
      }),
    )
    return {
      ...base,
      state: result.complete ? 'complete' : 'incomplete',
      // A filtered or empty diff may finish before the inference observer starts.
      inputTokens: result.usage.inputTokens ?? base.inputTokens,
      outputTokens: result.usage.outputTokens ?? base.outputTokens,
      ms,
      ...(result.coverage
        ? {
            coverage: {
              groupsPlanned: result.coverage.groupsPlanned,
              groupsCompleted: result.coverage.groupsCompleted,
              filesPlanned: result.coverage.filesPlanned,
              filesCompleted: result.coverage.filesCompleted,
              changedLines: result.coverage.changedLines,
              reviewedLines: result.coverage.reviewedLines,
            },
          }
        : null),
      stops: (result.diagnostics?.stops ?? []).map((s) => `${s.stage}:${s.code}`),
      findings,
      rejected: result.rejected.map((r) => ({ title: r.title, reason: r.reason })),
      skipped: result.skipped.map((s) => ({ path: s.path, reason: s.reason })),
      reads: [...reads].sort(),
      excerpts: excerptsFor(cwd, c.head, sections, [
        ...findings,
        ...c.answers.map((a) => ({ path: a.path, line: a.end })),
      ]),
    }
  } catch (error) {
    return {
      ...base,
      state: 'failed',
      ms: Date.now() - started,
      error: classifyError(error),
      reads: [...reads].sort(),
      excerpts: excerptsFor(
        cwd,
        c.head,
        sections,
        c.answers.map((a) => ({ path: a.path, line: a.end })),
      ),
    }
  }
}

export interface RawResults {
  version: 1
  runs: Array<CaseRun>
  /** Earlier failed attempts replaced by reruns, not part of the accuracy sample. */
  priorAttemptTokens?: number
}

// Refuse corrupted resume counters rather than treating them as extra quota.
const amount = (tokens: number | null | undefined) => {
  const n = tokens ?? 0
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error('Invalid benchmark token accounting')
  }
  return n
}

export const reportedTokens = (runs: ReadonlyArray<CaseRun>) =>
  runs.reduce((n, r) => n + amount(r.inputTokens) + amount(r.outputTokens), 0)

export const reviewCharge = (raw: RawResults) =>
  amount(raw.priorAttemptTokens) +
  reportedTokens(raw.runs) +
  raw.runs.reduce((n, r) => n + amount(r.estimatedTokens), 0)

/** Token ceiling for the next case, or undefined when the run must stop. */
export const nextCeiling = (used: number, stop = TOKEN_STOP) => {
  const left = stop - used
  return left < 500_000 ? undefined : Math.min(defaultBudget.maxTokens, left)
}

const isRawResults = (value: unknown): value is RawResults =>
  typeof value === 'object' &&
  value !== null &&
  'version' in value &&
  value.version === 1 &&
  'runs' in value &&
  Array.isArray(value.runs) &&
  (!('priorAttemptTokens' in value) ||
    (typeof value.priorAttemptTokens === 'number' &&
      Number.isSafeInteger(value.priorAttemptTokens) &&
      value.priorAttemptTokens >= 0))

const readRaw = async (file: string): Promise<RawResults> => {
  if (!existsSync(file)) {
    return { version: 1, runs: [] }
  }
  const value: unknown = JSON.parse(await readFile(file, 'utf8'))
  if (!isRawResults(value)) {
    throw new Error('The raw results file has an unknown format')
  }
  return value
}

const select = (args: ReadonlyArray<string>) => {
  const ids = args.filter((a) => !a.startsWith('--'))
  const unknown = ids.filter((id) => !dataset.some((c) => c.id === id))
  if (unknown.length) {
    throw new Error(`Unknown case: ${unknown.join(', ')}`)
  }
  return dataset.filter(
    (c) =>
      (!ids.length || ids.includes(c.id)) &&
      (!args.includes('--dev') || !c.heldOut) &&
      (!args.includes('--held-out') || c.heldOut) &&
      (!args.includes('--fresh') || c.fresh === true) &&
      (!args.includes('--original') || !c.fresh),
  )
}

const flag = (args: ReadonlyArray<string>, name: string) => {
  const i = args.indexOf(name)
  const value = i >= 0 ? args[i + 1] : undefined
  if (i >= 0 && (!value || value.startsWith('--'))) {
    throw new Error(`${name} needs a value`)
  }
  return value
}

const log = (text: string) => process.stderr.write(`${text}\n`)

async function preflight(cases: ReadonlyArray<BenchmarkCase>) {
  for (const c of cases) {
    try {
      const line = await withPublicCommits(
        { repo: c.repo, commits: [c.head, c.base], depth: FETCH_DEPTH },
        async (cwd) => {
          const context = await runEffect(prepare({ cwd, base: c.base, head: c.head }))
          const anchorable = c.answers.filter((a) => {
            const file = context.files.find((f) => f.path === a.path)
            for (let line = a.start; line <= a.end; line++) {
              if (file?.added.has(line)) {
                return true
              }
            }
            return false
          })
          return {
            id: c.id,
            mergeBaseOk: context.mergeBase === c.base,
            reviewable: context.files.length,
            skipped: context.skipped.length,
            inventoryBytes: Buffer.byteLength(context.inventory),
            answers: c.answers.length,
            anchorable: anchorable.length,
            outOfScope: c.answers.filter((a) => !context.files.some((f) => f.path === a.path))
              .length,
          }
        },
      )
      process.stdout.write(`${JSON.stringify(line)}\n`)
    } catch (error) {
      log(
        `${c.id}: ${isFetchError(error) ? 'Git fetch' : 'Preparation'} failed (${classifyError(error)})`,
      )
      process.exitCode = 1
    }
  }
}

/** A read-only GitHub API call through the authenticated GitHub CLI. */
const gh = (...args: Array<string>): JsonObject => {
  const value: unknown = JSON.parse(
    execFileSync('gh', ['api', ...args], {
      encoding: 'utf8',
      maxBuffer: 64 << 20,
      stdio: ['ignore', 'pipe', 'ignore'],
    }),
  )
  return isJsonObject(value) ? value : {}
}

/** `value.a.b...`, or undefined when a step is not an object. */
const pathIn = (value: Json | undefined, ...keys: Array<string>): Json | undefined =>
  keys.reduce<Json | undefined>((v, k) => (isJsonObject(v) ? v[k] : undefined), value)

const descriptionsQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    body userContentEdits(first: 100) { nodes { editedAt diff } } } } }`

/**
 * Read-only, through the GitHub CLI: each PR description as it read when CodeRabbit made its first
 * answer-key comment. Written to a private file outside the repository, never checked in.
 */
async function descriptions(cases: ReadonlyArray<BenchmarkCase>, outFile: string) {
  const out: Record<string, { at: string; text: string }> = {}
  for (const c of cases) {
    const [owner, name] = c.repo.split('/')
    const comment = gh(`repos/${c.repo}/pulls/comments/${c.answers[0]?.id ?? ''}`)
    const at = typeof comment.created_at === 'string' ? comment.created_at : ''
    const data = gh(
      'graphql',
      '-f',
      `query=${descriptionsQuery}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `number=${c.pr}`,
    )
    const pull = pathIn(data, 'data', 'repository', 'pullRequest')
    if (!at || !isJsonObject(pull)) {
      log(`${c.id}: description unavailable`)
      continue
    }
    const nodes = pathIn(pull, 'userContentEdits', 'nodes')
    const edits = (Array.isArray(nodes) ? nodes : []).flatMap((n: Json) =>
      isJsonObject(n) && typeof n.editedAt === 'string' && typeof n.diff === 'string'
        ? [{ editedAt: n.editedAt, text: n.diff }]
        : [],
    )
    out[c.id] = {
      at,
      text: descriptionAt(typeof pull.body === 'string' ? pull.body : '', edits, at),
    }
    log(`${c.id}: ${edits.length} edits, ${out[c.id].text.length} characters`)
  }
  await writeFile(outFile, `${JSON.stringify({ version: 1, descriptions: out }, null, 1)}\n`)
}

export const readDescriptions = async (
  file: string | undefined,
): Promise<Record<string, string>> => {
  if (!file) {
    return {}
  }
  const value: unknown = JSON.parse(await readFile(file, 'utf8'))
  const map = isJsonObject(value) ? pathIn(value, 'descriptions') : undefined
  return Object.fromEntries(
    Object.entries(isJsonObject(map) ? map : {}).flatMap(([id, d]) => {
      const text = pathIn(d, 'text')
      return typeof text === 'string' ? [[id, text]] : []
    }),
  )
}

async function review(
  cases: ReadonlyArray<BenchmarkCase>,
  model: ModelConfig,
  rawFile: string,
  texts: Record<string, string>,
  parallel: number,
) {
  // The server records what the endpoint reports about the model when a provider is tested.
  const detected = await discoverModelLimits(globalThis.fetch, model)
  const configured: ModelConfig = detected ? { ...model, detectedLimits: detected } : model
  const raw = await readRaw(rawFile)
  const remaining = await runQueue(cases, raw, parallel, reviewOne, async () =>
    writeFile(rawFile, redact(JSON.stringify(raw, null, 1), model)),
  )
  if (remaining.length) {
    log(
      `Token stop: ${reviewCharge(raw)} tokens including estimates. Not run: ${remaining.join(', ')}`,
    )
  }

  async function reviewOne(c: BenchmarkCase, maxTokens: number) {
    const description = texts[c.id]
    const fetchStarted = Date.now()
    let run: CaseRun
    try {
      run = await withPublicCommits(
        { repo: c.repo, commits: [c.head, c.base], depth: FETCH_DEPTH },
        async (cwd) => {
          const fetchMs = Date.now() - fetchStarted
          return {
            ...(await reviewCase(cwd, c, {
              model: configured,
              maxTokens,
              ...(description ? { description } : null),
            })),
            fetchMs,
          }
        },
      )
    } catch (error) {
      log(
        `${c.id}: ${isFetchError(error) ? 'Git fetch' : 'Preparation'} failed (${classifyError(error)})`,
      )
      process.exitCode = 1
      return
    }
    log(
      `${c.id}: ${run.state}${run.error ? ` (${run.error})` : ''}, ${run.findings.length} findings, ${reportedTokens([run])} reported + ${run.estimatedTokens ?? 0} estimated tokens, ${Math.round(run.ms / 1000)} s`,
    )
    return run
  }
}

/** Reserve before dispatch, then charge actual usage. A worker that cannot
 * reserve retires. The last active worker takes any work that still fits. */
export async function runQueue(
  cases: ReadonlyArray<BenchmarkCase>,
  raw: RawResults,
  parallel: number,
  run: (c: BenchmarkCase, maxTokens: number) => Promise<CaseRun | undefined>,
  save: () => Promise<void>,
  stop = TOKEN_STOP,
) {
  const queue = cases.filter((c) => !raw.runs.some((r) => r.id === c.id && r.state !== 'failed'))
  let reserved = 0
  let writing = Promise.resolve()
  const worker = async () => {
    for (;;) {
      const cap = nextCeiling(reviewCharge(raw) + reserved, stop)
      if (cap === undefined) {
        return
      }
      const c = queue.shift()
      if (!c) {
        return
      }
      reserved += cap
      const result = await run(c, cap)
      reserved -= cap
      if (!result) {
        continue
      }
      const old = raw.runs.find((r) => r.id === c.id)
      if (old) {
        raw.priorAttemptTokens =
          (raw.priorAttemptTokens ?? 0) + reportedTokens([old]) + (old.estimatedTokens ?? 0)
      }
      raw.runs = [...raw.runs.filter((r) => r.id !== c.id), result]
      // Concurrent filesystem writes can leave a stale or truncated resume file.
      writing = writing.then(save)
      await writing
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, parallel) }, worker))
  return queue.map((c) => c.id)
}

async function score(
  model: ModelConfig,
  rawFile: string,
  reportFile: string,
  force: boolean,
  selected: ReadonlyArray<BenchmarkCase>,
) {
  if (existsSync(reportFile) && !force) {
    throw new Error('The report file exists. Pass --force to replace it.')
  }
  const raw = await readRaw(rawFile)
  const reviewTokens = reviewCharge(raw)
  if (reviewTokens >= TOKEN_STOP) {
    throw new Error('The run already reached its token stop')
  }
  const { judge, usage } = makeJudge(model)
  const guarded: typeof judge = {
    match: (m) => guard(() => judge.match(m)),
    validity: (m) => guard(() => judge.validity(m)),
    rejected: (m, n) => guard(() => judge.rejected(m, n)),
  }
  function guard<A>(f: () => Promise<A>) {
    if (reviewTokens + usage.inputTokens + usage.outputTokens >= TOKEN_STOP) {
      throw new Error('Hard stop reached while judging')
    }
    return f()
  }
  const cases = []
  for (const c of selected) {
    cases.push(
      await scoreCase(
        c,
        raw.runs.find((r) => r.id === c.id),
        guarded,
        SPLIT_SEED,
      ),
    )
    log(`${c.id}: scored`)
  }
  const report = {
    schema: 1,
    generated: new Date().toISOString().slice(0, 10),
    dataset: {
      cases: selected.length,
      answers: selected.reduce((n, c) => n + c.answers.length, 0),
      splitSeed: SPLIT_SEED,
      freshSeed: FRESH_SEED,
    },
    limits: serverBudget(),
    tokenStop: TOKEN_STOP,
    reviewTokensIncludingEstimatesAndRetries: reviewTokens,
    judge: usage,
    summary: summarize(cases),
    cases,
  }
  await writeFile(reportFile, `${redact(JSON.stringify(report, null, 2), model)}\n`)
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  const issues = problems(dataset)
  if (issues.length) {
    throw new Error(`Invalid dataset: ${issues.join('; ')}`)
  }
  const named = ['--config', '--raw', '--report', '--descriptions', '--out', '--parallel']
  const values = new Set(named.flatMap((n) => [n, flag(args, n)]))
  const rest = args.filter((a) => !values.has(a))
  if (command === 'preflight') {
    return preflight(select(rest))
  }
  const outFile = flag(args, '--out')
  if (command === 'descriptions' && outFile) {
    return descriptions(select(rest), outFile)
  }
  const rawFile = flag(args, '--raw')
  if (!rawFile) {
    throw new Error('--raw is required')
  }
  const model = await loadModelConfig(flag(args, '--config'))
  if (command === 'review') {
    const parallel = Math.min(4, Number(flag(args, '--parallel') ?? 1) || 1)
    const texts = await readDescriptions(flag(args, '--descriptions'))
    return review(select(rest), model, rawFile, texts, parallel)
  }
  const reportFile = flag(args, '--report')
  if (command === 'score' && reportFile) {
    return score(model, rawFile, reportFile, args.includes('--force'), select(rest))
  }
  throw new Error(
    'Usage: run.ts preflight | descriptions --out <file> | review --raw <file> [--descriptions <file>] [--parallel n] | score --raw <file> --report <file>',
  )
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    // Our own messages name settings, never values. Provider errors are reduced to a class.
    const own = error instanceof Error && !/https?:\/\//.test(error.message)
    log(own ? error.message : `Failed (${classifyError(error)})`)
    log('See docs/research/coderabbit-comparison.md.')
    process.exitCode = 1
  })
}
