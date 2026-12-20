import { reporting } from '../evals/scripted-provider'
// Offline context-window probe. Count the entire serialized request (including
// tool/response schemas) plus its requested output. Not a real model tokenizer.
import { statuses } from '../evals/assessment'
import { makeRepo } from '../evals/repo'
import { startScriptedProvider, textOf } from '../evals/scripted-provider'
import { reviewWith, runEffect } from '../packages/reviewer/src/index'
import { hasCompleteCoverage } from '../packages/core/src/index'

const files = Object.fromEntries(
  Array.from({ length: 36 }, (_, file) => [
    `src/area${file % 3}/item-${file}.ts`,
    Array.from(
      { length: 24 },
      (_, line) => `export const unique_${file}_${line} = { index: ${line}, label: 'São Paulo' }`,
    ).join('\n') + '\n',
  ]),
)
const repo = makeRepo({ base: { 'README.md': 'start\n' }, changes: [files] })

const report = (value: object) => process.stdout.write(`${JSON.stringify(value)}\n`)

async function run(window: number, actual = window, maxInputTokens?: number) {
  const delivered = new Set<string>()
  let peak = 0
  let refusals = 0
  let reserve = 0
  const provider = await startScriptedProvider((req) => {
    const size = Math.ceil(Buffer.byteLength(JSON.stringify(req)) / 3)
    if ('max_tokens' in req && typeof req.max_tokens === 'number') {
      reserve = req.max_tokens
    }
    if (!reserve || size + reserve > actual || size > (maxInputTokens ?? Infinity)) {
      refusals++
      return {
        status: 400,
        body: {
          error: {
            type: 'invalid_request_error',
            code: 'context_length_exceeded',
            message: 'Maximum context length exceeded',
          },
        },
      }
    }
    peak = Math.max(peak, size + reserve)
    const usage = { prompt_tokens: size, completion_tokens: 80 }
    const prompt = req.messages
      .filter((m) => m.role === 'user')
      .map(textOf)
      .join('\n')
    const entries = [...prompt.matchAll(/^### File (\d+): (\S+) /gm)]
    if (!reporting(req) && !req.messages.some((m) => m.role === 'tool') && entries.length) {
      for (const match of prompt.matchAll(/unique_\d+_\d+/g)) {
        delivered.add(match[0])
      }
      return {
        usage,
        toolCalls: [
          { name: 'readFile', arguments: { path: entries[0][2], startLine: 1, endLine: 3 } },
        ],
      }
    }
    const checking = reporting(req)
    return {
      usage,
      review: {
        summary: 'Checked',
        walkthrough: [],
        candidates: [],
        ...(checking
          ? statuses(
              entries.length,
              entries.map((x) => Number(x[1])),
            )
          : null),
      },
    }
  })
  try {
    const result = await runEffect(
      reviewWith({
        cwd: repo.dir,
        base: 'main',
        head: 'feature',
        model: {
          baseUrl: provider.baseUrl,
          model: 'fixture',
          contextWindowTokens: window,
          maxInputTokens,
        },
      }),
    )
    const expected = Object.keys(files).length * 24
    const ok =
      peak <= actual &&
      reserve > 0 &&
      hasCompleteCoverage(result) &&
      result.coverage?.reviewedLines === expected &&
      delivered.size === expected &&
      (actual < window ? refusals > 0 : refusals === 0) &&
      provider.requests.length <= 60
    report({
      window,
      actual,
      maxInputTokens,
      reserve,
      peak,
      refusals,
      requests: provider.requests.length,
      delivered: delivered.size,
      coverage: result.coverage?.reviewedLines,
      ok,
    })
    if (!ok) {
      process.exitCode = 1
    }
  } catch (error) {
    report({
      window,
      actual,
      maxInputTokens,
      reserve,
      peak,
      refusals,
      error: error instanceof Error ? error.message : 'probe failed',
    })
    process.exitCode = 1
  } finally {
    await provider.close()
  }
}
try {
  for (const window of [8192, 16_384, 32_768, 65_536, 128_000, 1_000_000]) {
    await run(window)
  }
  await run(8192, 8192, 4096)
  await run(1_000_000, 1_000_000, 8192)
  await run(128_000, 16_384)
  await run(128_000, 8192)
} finally {
  repo.cleanup()
}
