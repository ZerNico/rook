import { reporting } from '../evals/scripted-provider'
// Local-only. Check which individual lines actually reach a successful model request,
// independently of the reviewer's own coverage ledger. Provider cap is in bytes,
// not an approximation of the tokenizer used by a particular deployment.
import { statuses } from '../evals/assessment'
import { makeRepo } from '../evals/repo'
import { startScriptedProvider, textOf } from '../evals/scripted-provider'
import { defaultBudget, reviewWith, runEffect } from '../packages/reviewer/src/index'
import type { Budget } from '../packages/reviewer/src/index'
import { hasCompleteCoverage } from '../packages/core/src/index'

const source = (i: number, count: number) =>
  Array.from(
    { length: count },
    (_, j) =>
      `export const setting${j} = { key: 'id_${i}_${j}', label: 'example value', enabled: false }`,
  ).join('\n') + '\n'
const many = Object.fromEntries(
  Array.from({ length: 320 }, (_, i) => [
    `src/area${i % 8}/service_${String(i).padStart(3, '0')}.ts`,
    source(i, 40),
  ]),
)
const huge = { 'src/big.ts': source(0, 8000) }
// Shaped like the reported failure: 320 new files, about 1.55 MB of unified diff, ~30k diff rows.
const wideSource = (i: number, count: number) =>
  Array.from(
    { length: count },
    (_, j) => `export const s${j} = { key: 'id_${i}_${j}', on: 0 }`,
  ).join('\n') + '\n'
const wide = Object.fromEntries(
  Array.from({ length: 320 }, (_, i) => [
    `src/area${i % 8}/service_${String(i).padStart(3, '0')}.ts`,
    wideSource(i, 97),
  ]),
)
// A small gateway, many independent directories, and a mixture of large and
// tiny files. Match the observed file/line counts without using real PR data.
const split = Object.fromEntries(
  Array.from({ length: 319 }, (_, i) => [
    `src/module_${Math.floor(i / 4)}/part_${i}.ts`,
    wideSource(i, [8, 25, 55, 160][i % 4] + (i < 125 ? 1 : 0)).replaceAll(
      'on: 0',
      'enabled: false, on: 0',
    ),
  ]),
)
interface Scenario {
  name: string
  files: Record<string, string>
  window?: number
  budget?: Partial<Budget>
  limit?: number
  /** Reported input tokens per serialized byte, instead of the stub's fixed 100. */
  estimateUsage?: boolean | number
  requestReads?: boolean
  adaptive?: boolean
  expect: 'complete' | 'partial'
}
const scenarios: Array<Scenario> = [
  {
    name: 'adaptive-split-32k',
    files: split,
    window: 32_768,
    adaptive: true,
    requestReads: true,
    estimateUsage: true,
    expect: 'complete',
  },
  {
    name: 'adaptive-32k',
    files: many,
    adaptive: true,
    requestReads: true,
    estimateUsage: true,
    expect: 'complete',
  },
  {
    name: 'adaptive-1m',
    files: wide,
    window: 1_000_000,
    adaptive: true,
    requestReads: true,
    estimateUsage: true,
    expect: 'complete',
  },
  { name: 'default', files: many, expect: 'complete' },
  { name: 'estimated-usage', files: many, estimateUsage: true, expect: 'partial' },
  {
    name: 'small-window',
    files: many,
    window: 32_768,
    limit: 64_000,
    budget: { maxRequests: 100 },
    expect: 'complete',
  },
  { name: 'file-cap', files: many, budget: { maxFiles: 150 }, expect: 'partial' },
  {
    name: 'oversize-hunk',
    files: huge,
    window: 32_768,
    limit: 64_000,
    budget: { maxRequests: 100 },
    expect: 'complete',
  },
  {
    name: 'provider-overflow',
    files: { 'src/big.ts': source(0, 1000) },
    window: 128_000,
    limit: 48_000,
    budget: { maxRequests: 40 },
    expect: 'complete',
  },
  // 1M-token window with a fixed 600k budget: parts must be sized by the run's token share, not by
  // the window. With stub usage everything fits; with usage near the estimate only part does.
  { name: 'wide-1m', files: wide, window: 1_000_000, expect: 'complete' },
  { name: 'wide-1m-usage', files: wide, window: 1_000_000, estimateUsage: true, expect: 'partial' },
  {
    name: 'wide-1m-reads',
    files: wide,
    window: 1_000_000,
    estimateUsage: true,
    requestReads: true,
    expect: 'partial',
  },
  {
    name: 'wide-1m-heavy-usage',
    files: wide,
    window: 1_000_000,
    estimateUsage: 1.5,
    expect: 'partial',
  },
  {
    name: 'request-cap',
    files: huge,
    window: 32_768,
    budget: { maxRequests: 4 },
    expect: 'partial',
  },
]
async function probe(s: Scenario) {
  const repo = makeRepo({ base: { 'README.md': 'sample\n' }, changes: [s.files] })
  const seen = new Set<string>()
  const expected = Object.values(s.files).reduce((n, f) => n + f.split('\n').length - 1, 0)
  let diffBytes = 0
  let diffRows = 0
  let overflow = 0
  let assessments = 0
  let maxBytes = 0
  const provider = await startScriptedProvider((request) => {
    const size = Buffer.byteLength(JSON.stringify(request.messages))
    maxBytes = Math.max(maxBytes, size)
    if (size > (s.limit ?? Infinity)) {
      overflow++
      return {
        status: 400,
        body: {
          error: {
            message: 'maximum context length exceeded',
            code: 'context_length_exceeded',
            type: 'invalid_request_error',
          },
        },
      }
    }
    // Standard scripted replies report 100/20 tokens. Estimated scenarios instead
    // charges repeated context to exercise the review-wide stop threshold.
    const usage = s.estimateUsage
      ? {
          prompt_tokens: Math.ceil(size / (s.estimateUsage === true ? 3 : s.estimateUsage)),
          completion_tokens: 20,
        }
      : undefined
    const input = request.messages.find((m) => m.role === 'user')
    const files = input ? [...textOf(input).matchAll(/^### File (\d+): (\S+) /gm)] : []
    // A one-request job delivers the diff directly with the reporting tools.
    // Count only actual marker lines in a successful initial investigation prompt.
    if (input && files.length && !request.messages.some((m) => m.role === 'tool')) {
      for (const match of textOf(input).matchAll(/key: '(id_\d+_\d+)'/g)) {
        seen.add(match[1])
      }
    }
    if (!reporting(request)) {
      if (s.requestReads && files.length && !request.messages.some((m) => m.role === 'tool')) {
        return {
          toolCalls: files.slice(0, 2).map(([, , path]) => ({
            name: 'readFile',
            arguments: { path, startLine: 1, endLine: 3 },
          })),
          usage,
        }
      }
      return { content: 'Done', usage }
    }
    const assessing = reporting(request)
    if (assessing && request.messages.some((m) => m.role === 'tool')) {
      assessments++
    }
    return {
      usage,
      review: {
        summary: 'Synthetic only',
        walkthrough: [],
        candidates: [],
        ...(assessing
          ? statuses(
              files.length,
              files.map(([, id]) => Number(id)),
            )
          : null),
      },
    }
  })
  try {
    const result = await runEffect(
      reviewWith(
        {
          cwd: repo.dir,
          base: repo.commits.base,
          head: repo.commits.head,
          model: { baseUrl: provider.baseUrl, model: 'scripted', contextWindowTokens: s.window },
          onContext: ({ diff }) => {
            diffBytes = Buffer.byteLength(diff)
            diffRows = diff.split('\n').length
          },
        },
        {
          budget: s.adaptive
            ? undefined
            : {
                maxTokens: 600_000,
                maxRequests: 60,
                maxToolCalls: 80,
                wallSeconds: 600,
                ...s.budget,
              },
        },
      ),
    )
    const counts = result.coverage
    const ok =
      result.complete === (s.expect === 'complete') &&
      (!s.requestReads ||
        (assessments > 0 &&
          result.usage.toolCalls > 0 &&
          counts?.reviewedLines === seen.size &&
          (result.complete || result.diagnostics?.stages.synthesis.requests === 0))) &&
      (s.name !== 'provider-overflow' || (overflow > 0 && (counts?.contextRetries ?? 0) > 0)) &&
      (result.complete ||
        (counts !== undefined &&
          counts.reviewedLines > 0 &&
          counts.reviewedLines < expected &&
          // Lines counted as reviewed must have reached the model.
          seen.size >= counts.reviewedLines &&
          !hasCompleteCoverage(result))) &&
      (!result.complete ||
        (seen.size === expected &&
          hasCompleteCoverage(result) &&
          counts?.reviewedLines === expected)) &&
      provider.requests.length <=
        (s.budget?.maxRequests ?? (s.adaptive ? defaultBudget.maxRequests : 60))
    const report = {
      scenario: s.name,
      complete: result.complete,
      expected,
      diffBytes,
      diffRows,
      uniqueLinesSeen: seen.size,
      usage: result.usage,
      requests: provider.requests.length,
      ...(s.requestReads ? { assessments, toolCalls: result.usage.toolCalls } : null),
      maxBytes,
      overflow,
      coverage: counts,
      skipped: result.skipped.length,
      firstReason: result.skipped[0]?.reason,
      ok,
    }
    process.stdout.write(`${JSON.stringify(report)}\n`)
    if (!ok) {
      process.exitCode = 1
    }
  } catch (error) {
    process.stderr.write(`${s.name}: ${error instanceof Error ? error.message : 'review failed'}\n`)
    process.exitCode = 1
  } finally {
    await provider.close()
    repo.cleanup()
  }
}
for (const scenario of scenarios) {
  await probe(scenario)
}
