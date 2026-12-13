// Eval runner. Offline by default against the scripted provider; `--live` sends the synthetic
// fixture code (never real repositories) to the endpoint in ROOK_MODEL_BASE_URL / ROOK_MODEL.
// Neither the endpoint nor the model name is printed or written to a report.
//
//   pnpm exec vpx ./evals/run.ts                  # offline plumbing check, all pairs
//   pnpm exec vpx ./evals/run.ts --held-out       # only held-out pairs
//   pnpm exec vpx ./evals/run.ts --dev            # only development pairs
//   pnpm exec vpx ./evals/run.ts --pair paginate  # one pair (repeatable)
//   pnpm exec vpx ./evals/run.ts --report out.json  # also write a machine-readable report (new file)
//   pnpm exec vpx ./evals/run.ts --scenarios      # scripted pipeline scenarios (offline only)
//   pnpm exec vpx ./evals/run.ts --list           # pairs, bug classes and split
//   ROOK_MODEL_BASE_URL=... ROOK_MODEL=... ROOK_MODEL_API_KEY_FILE=... pnpm exec vpx ./evals/run.ts --live
import { readFileSync } from 'node:fs'
import { normalizeBaseUrl } from '../packages/reviewer/src/index'
import { readLimits } from '../apps/cli/src/limits'
import { cases } from './cases'
import { heuristicModel } from './heuristic-model'
import { buildReport, reserveReport, UsageError, writeReport } from './report'
import { mismatches, runScenario, scenarios } from './scenarios'
import { classifyError, formatPairs, formatScores, runCase, scorePairs } from './score'
import type { CaseScore } from './score'
import { startScriptedProvider } from './scripted-provider'
import { suiteDigest, suiteVersion } from './suite'

const args = process.argv.slice(2)
const live = args.includes('--live')
const heldOutOnly = args.includes('--held-out')
const devOnly = args.includes('--dev')
const pairIds = args.flatMap((a, i) => (a === '--pair' && args[i + 1] ? [args[i + 1]] : []))

const valueOf = (flag: string) => {
  const at = args.indexOf(flag)
  if (at < 0) {
    return undefined
  }
  const value = args[at + 1]
  if (!value || value.startsWith('--')) {
    throw new UsageError(`${flag} needs a value`)
  }
  return value
}

const selected = cases.filter(
  (c) =>
    (!heldOutOnly || c.heldOut) &&
    (!devOnly || !c.heldOut) &&
    (pairIds.length === 0 || pairIds.includes(c.pair)),
)

const printReport = (scores: Array<CaseScore>) => {
  process.stdout.write(
    `suite version ${suiteVersion} (${suiteDigest(cases)})\n${formatScores(scores)}\n\n` +
      `${formatPairs(scorePairs(selected, scores))}\n`,
  )
  process.exitCode = scores.length === selected.length && scores.every((s) => s.ok) ? 0 : 1
}

/** Read the provider settings without ever echoing them back, including in error messages. */
const liveConfig = () => {
  const baseUrl = process.env.ROOK_MODEL_BASE_URL
  const model = process.env.ROOK_MODEL
  if (!baseUrl || !model) {
    throw new UsageError('Set ROOK_MODEL_BASE_URL and ROOK_MODEL for --live')
  }
  if (process.env.ROOK_MODEL_API_KEY && process.env.ROOK_MODEL_API_KEY_FILE) {
    throw new UsageError('Set ROOK_MODEL_API_KEY or ROOK_MODEL_API_KEY_FILE, not both')
  }
  try {
    normalizeBaseUrl(baseUrl)
  } catch (error) {
    // The reviewer's configuration errors describe the problem without quoting the value.
    throw new UsageError(error instanceof Error ? error.message : 'Invalid ROOK_MODEL_BASE_URL')
  }
  const keyFile = process.env.ROOK_MODEL_API_KEY_FILE
  let apiKey = process.env.ROOK_MODEL_API_KEY
  if (keyFile) {
    try {
      apiKey = readFileSync(keyFile, 'utf8').trim()
    } catch {
      throw new UsageError('ROOK_MODEL_API_KEY_FILE cannot be read')
    }
  }
  try {
    return { baseUrl, model, apiKey, ...readLimits() }
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : 'Invalid model limits')
  }
}

const main = async () => {
  const reportPath = valueOf('--report')
  if (args.includes('--list')) {
    for (const c of cases.filter((x) => x.kind === 'regression')) {
      process.stdout.write(
        `${c.pair.padEnd(22)} ${c.bugClass.padEnd(22)} ${c.heldOut ? 'held-out' : 'dev'}\n`,
      )
    }
    return
  }
  if (args.includes('--scenarios')) {
    if (live) {
      throw new UsageError('Scenarios are scripted and never run live')
    }
    if (reportPath) {
      throw new UsageError('--report applies to pair runs, not scenarios')
    }
    let failed = 0
    for (const s of scenarios) {
      const score = await runScenario(s)
      const wrong = mismatches(s, score)
      failed += wrong.length > 0 ? 1 : 0
      process.stdout.write(
        `${wrong.length === 0 ? 'PASS' : 'FAIL'}  ${s.name.padEnd(28)} ${s.purpose}\n` +
          wrong.map((w) => `      ${w}\n`).join(''),
      )
    }
    process.exitCode = failed === 0 ? 0 : 1
    return
  }
  if (selected.length === 0) {
    throw new UsageError('No cases match the selection')
  }
  // Settings are validated and the report path is claimed before the first case, so nothing is
  // spent on a run whose result cannot be recorded.
  const config = live ? liveConfig() : undefined
  if (reportPath) {
    reserveReport(reportPath)
  }
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  const scores: Array<CaseScore> = []
  const provider = config ? undefined : await startScriptedProvider(heuristicModel)
  try {
    if (config) {
      process.stderr.write(
        `Live eval: sending ${selected.length} synthetic cases to the configured endpoint.\n`,
      )
    }
    const model = config ?? { baseUrl: provider?.baseUrl ?? '', model: 'scripted' }
    for (const c of selected) {
      if (controller.signal.aborted) {
        break
      }
      scores.push(await runCase(c, model, controller.signal))
    }
  } finally {
    await provider?.close()
    if (reportPath) {
      writeReport(
        reportPath,
        buildReport({
          mode: live ? 'live' : 'scripted-offline',
          split: heldOutOnly ? 'held-out' : devOnly ? 'dev' : 'all',
          pairIds,
          selected,
          scores,
          pairs: scorePairs(selected, scores),
        }),
      )
    }
  }
  printReport(scores)
}

main().catch((error: unknown) => {
  // Only messages this runner wrote itself are printed. Anything else (provider, network, file
  // system) can quote an endpoint, a path or a credential, so it is reduced to a class.
  process.stderr.write(
    `${error instanceof UsageError ? error.message : `Eval run failed (${classifyError(error)})`}\n`,
  )
  process.exitCode = 1
})
