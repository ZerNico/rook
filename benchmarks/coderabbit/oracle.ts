// Manual only. The verifier oracle: send the development answer key straight to Rook's verifier as
// claims, together with decoys that the labelling rules do not count as defects, and count how
// often it rejects a known defect or confirms a decoy. No investigation runs. Fetched code is
// never executed, and held-out cases are never read.
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { classifyError } from '../../evals/score'
import { runEffect, verifyClaims } from '../../packages/reviewer/src/index'
import type { ClaimAllowance, ClaimVerdict } from '../../packages/reviewer/src/index'
import { prepare } from '../../packages/reviewer/src/snapshot'
import { isJsonObject } from '../json'
import { loadModelConfig, redact } from '../model-config'
import { withPublicCommits } from '../public-git'
import type { AnswerItem, BenchmarkCase } from './dataset'
import { dataset } from './dataset'
import decoyData from './decoys.json' with { type: 'json' }

export interface Decoy {
  case: string
  id: string
  path: string
  line: number
  /** Why the labelling rules do not count it: tests, docs, wording, performance or benchmark. */
  kind: string
  claim: string
  link: string
}

export const decoys: ReadonlyArray<Decoy> = decoyData.decoys

/** What one verification may use, about what a candidate gets inside an ordinary review. */
export const ORACLE_ALLOWANCE: ClaimAllowance = {
  maxTokens: 200_000,
  maxRequests: 10,
  maxToolCalls: 20,
  wallSeconds: 300,
  maxTurns: 6,
}
/** Hard stop for one oracle run, in reported tokens. */
export const ORACLE_STOP = 12_000_000
const FETCH_DEPTH = 64
const ANCHOR_RADIUS = 5

/**
 * The line a claim is anchored on: the last added line in the range, else the added line nearest
 * to its end within a few lines. Undefined when Rook could not comment there.
 */
export const anchorLine = (added: ReadonlySet<number>, start: number, end: number) => {
  for (let line = end; line >= start; line--) {
    if (added.has(line)) {
      return line
    }
  }
  for (let d = 1; d <= ANCHOR_RADIUS; d++) {
    for (const line of [end + d, start - d]) {
      if (added.has(line)) {
        return line
      }
    }
  }
  return undefined
}

/** A claim built from a paraphrase only, with the commented range as its evidence. */
export const claimOf = (
  path: string,
  line: number,
  start: number,
  end: number,
  text: string,
  severity: 'major' | 'minor',
) => ({
  path,
  line,
  title: text,
  severity,
  trigger: '',
  consequence: '',
  explanation: text,
  evidence: [
    `${path}:${Math.min(start, line)}${Math.max(end, line) !== Math.min(start, line) ? `-${Math.max(end, line)}` : ''} is the code this claim is about`,
  ],
  suggestion: null,
})

export interface OracleRow {
  case: string
  id: string
  kind: 'answer' | 'decoy'
  /** Answer category or decoy kind. */
  group: string
  line?: number
  verdict: ClaimVerdict['verdict'] | 'not-anchorable'
  reason: string
  /** Reported input tokens plus `estimatedTokens`. */
  inputTokens: number
  outputTokens: number
  /** Charged for requests that reported no usage. Part of `inputTokens`. */
  estimatedTokens?: number
  /** Confirmed on another trigger than the claim states. Oracle claims state none. */
  corrected?: true
}

const rate = (n: number, total: number) => (total ? Math.round((n / total) * 1000) / 1000 : null)

/** Rates over anchorable claims. Insufficient and skipped verdicts are neither pass nor reject. */
export function summarizeOracle(rows: ReadonlyArray<OracleRow>) {
  const part = (kind: OracleRow['kind']) => {
    const all = rows.filter((r) => r.kind === kind && r.verdict !== 'not-anchorable')
    const count = (v: OracleRow['verdict']) => all.filter((r) => r.verdict === v).length
    const groups: Record<string, { total: number; confirmed: number; rejected: number }> = {}
    for (const r of all) {
      const g = (groups[r.group] ??= { total: 0, confirmed: 0, rejected: 0 })
      g.total++
      g.confirmed += r.verdict === 'confirmed' ? 1 : 0
      g.rejected += r.verdict === 'rejected' ? 1 : 0
    }
    return {
      claims: all.length,
      notAnchorable: rows.filter((r) => r.kind === kind && r.verdict === 'not-anchorable').length,
      confirmed: count('confirmed'),
      /** Of the confirmed ones, those the verifier confirmed on a trigger it gave itself. */
      corrected: all.filter((r) => r.verdict === 'confirmed' && r.corrected === true).length,
      rejected: count('rejected'),
      insufficient: count('insufficient'),
      skipped: count('skipped'),
      errors: count('error'),
      confirmRate: rate(count('confirmed'), all.length),
      rejectRate: rate(count('rejected'), all.length),
      groups,
    }
  }
  const answers = part('answer')
  const decoys = part('decoy')
  return {
    answers,
    decoys,
    /** Known defects the verifier ruled out. */
    falseRejectRate: answers.rejectRate,
    /** Known defects that did not pass, including insufficient and skipped ones. */
    notConfirmedRate: rate(answers.claims - answers.confirmed, answers.claims),
    /** Decoys the verifier confirmed. */
    falseConfirmRate: decoys.confirmRate,
    /** Reported tokens plus the estimate charged for requests that reported no usage. */
    tokens: rows.reduce((n, r) => n + r.inputTokens + r.outputTokens, 0),
    estimatedTokens: rows.reduce((n, r) => n + (r.estimatedTokens ?? 0), 0),
  }
}

const severityOf = (a: AnswerItem) =>
  a.category === 'crash' || a.category === 'security' || a.category === 'data-integrity'
    ? 'major'
    : 'minor'

/** One claim in a run, so a retry can replace exactly the claims that failed. */
export const rowKey = (r: Pick<OracleRow, 'kind' | 'id'>) => `${r.kind}:${r.id}`

/** Run the oracle on one development case in a repository that holds both commits. */
async function oracleCase(
  cwd: string,
  c: BenchmarkCase,
  model: Parameters<typeof verifyClaims>[0]['model'],
  only?: ReadonlySet<string>,
): Promise<Array<OracleRow>> {
  const snap = await runEffect(prepare({ cwd, base: c.base, head: c.head }))
  const addedOf = (path: string) => snap.files.find((f) => f.path === path)?.added ?? new Set()
  const items = [
    ...c.answers.map((a) => ({
      kind: 'answer' as const,
      id: a.id,
      group: a.category,
      line: anchorLine(addedOf(a.path), a.start, a.end),
      claim: (line: number) => claimOf(a.path, line, a.start, a.end, a.issue, severityOf(a)),
    })),
    ...decoys.flatMap((d) =>
      d.case === c.id
        ? [
            {
              kind: 'decoy' as const,
              id: d.id,
              group: d.kind,
              line: anchorLine(addedOf(d.path), d.line, d.line),
              claim: (line: number) => claimOf(d.path, line, d.line, d.line, d.claim, 'minor'),
            },
          ]
        : [],
    ),
  ]
  const wanted = only ? items.filter((i) => only.has(rowKey(i))) : items
  const anchored = wanted.filter((i) => i.line !== undefined)
  const verdicts = await runEffect(
    verifyClaims(
      { cwd, base: c.base, head: c.head, model },
      anchored.map((i) => i.claim(i.line ?? 0)),
      ORACLE_ALLOWANCE,
    ),
  )
  return wanted.map((i) => {
    const at = anchored.indexOf(i)
    const v = at >= 0 ? verdicts[at] : undefined
    return {
      case: c.id,
      id: i.id,
      kind: i.kind,
      group: i.group,
      ...(i.line !== undefined ? { line: i.line } : null),
      verdict: v?.verdict ?? 'not-anchorable',
      reason: v?.reason ?? 'No added line near the comment',
      inputTokens: v?.inputTokens ?? 0,
      outputTokens: v?.outputTokens ?? 0,
      ...(v?.estimatedTokens ? { estimatedTokens: v.estimatedTokens } : null),
      ...(v?.corrected ? { corrected: true as const } : null),
    }
  })
}

const isRow = (value: unknown): value is OracleRow =>
  isJsonObject(value) && typeof value.case === 'string' && typeof value.verdict === 'string'

const log = (text: string) => process.stderr.write(`${text}\n`)

async function main() {
  const args = process.argv.slice(2)
  const flag = (name: string) => {
    const i = args.indexOf(name)
    return i >= 0 ? args[i + 1] : undefined
  }
  const outFile = flag('--out')
  if (!outFile) {
    throw new Error('Usage: oracle.ts --config <file> --out <raw.json> [--parallel n] [case ...]')
  }
  const model = await loadModelConfig(flag('--config'))
  const parallel = Math.max(1, Math.min(4, Number(flag('--parallel') ?? 1)))
  const named = args.filter(
    (a, i) => !a.startsWith('--') && !['--config', '--out', '--parallel'].includes(args[i - 1]),
  )
  const stored: unknown = existsSync(outFile) ? JSON.parse(await readFile(outFile, 'utf8')) : {}
  const raw: { version: 1; rows: Array<OracleRow> } = {
    version: 1,
    rows: isJsonObject(stored) && Array.isArray(stored.rows) ? stored.rows.filter(isRow) : [],
  }
  // A case runs when it has no rows yet. A case with failed claims reruns only those claims.
  const failed = (id: string) =>
    new Set(raw.rows.filter((r) => r.case === id && r.verdict === 'error').map(rowKey))
  const todo = dataset.filter(
    (c) =>
      !c.heldOut &&
      (!named.length || named.includes(c.id)) &&
      (!raw.rows.some((r) => r.case === c.id) || failed(c.id).size > 0),
  )
  const used = () => raw.rows.reduce((n, r) => n + r.inputTokens + r.outputTokens, 0)
  const queue = [...todo]
  const worker = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      if (used() >= ORACLE_STOP) {
        log(`Hard stop at ${used()} tokens. ${c.id} not run.`)
        continue
      }
      const retry = raw.rows.some((r) => r.case === c.id) ? failed(c.id) : undefined
      try {
        const rows = await withPublicCommits(
          { repo: c.repo, commits: [c.head, c.base], depth: FETCH_DEPTH },
          (cwd) => oracleCase(cwd, c, model, retry),
        )
        const replaced = new Set(rows.map(rowKey))
        raw.rows = [...raw.rows.filter((r) => r.case !== c.id || !replaced.has(rowKey(r))), ...rows]
        await writeFile(outFile, redact(JSON.stringify(raw, null, 1), model))
        log(`${c.id}: ${rows.length} claims, total ${used()} tokens`)
      } catch (error) {
        log(`${c.id}: failed (${classifyError(error)})`)
        process.exitCode = 1
      }
    }
  }
  await Promise.all(Array.from({ length: parallel }, worker))
  process.stdout.write(`${JSON.stringify(summarizeOracle(raw.rows), null, 2)}\n`)
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    const own = error instanceof Error && !/https?:\/\//.test(error.message)
    log(own ? error.message : `Failed (${classifyError(error)})`)
    process.exitCode = 1
  })
}
