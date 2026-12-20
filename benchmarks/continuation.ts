import { reporting } from '../evals/scripted-provider'
// Offline: exercise the same durable cursor that the server stores, with a new
// synthetic Git repository, no credentials and an in-process scripted provider.
import { statuses } from '../evals/assessment'
import assert from 'node:assert/strict'
import { hasCompleteCoverage } from '../packages/core/src/index'
import { reviewWith, runEffect } from '../packages/reviewer/src/index'
import type { ReviewCheckpoint } from '../packages/reviewer/src/index'
import { makeRepo } from '../evals/repo'
import { startScriptedProvider, textOf } from '../evals/scripted-provider'

const source = (index: number, lines: number) =>
  Array.from(
    { length: lines },
    (_, i) => `export const field${i} = transform('line_${index}_${i}')`,
  ).join('\n') + '\n'

// Pin the old standard limits to force the continuation path, even when a
// size-adaptive default would complete this fixture in a single pass.
const fixed = { maxTokens: 600_000, maxRequests: 60, maxToolCalls: 80, wallSeconds: 600 }
async function replay(name: string, count: number, lines: number) {
  const files = Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`src/area${i % 8}/service_${i}.ts`, source(i, lines)]),
  )
  const repo = makeRepo({ base: { 'README.md': 'sample\n' }, changes: [files] })
  const seen = new Set<string>()
  let deliveries = 0
  let maxInput = 0
  const provider = await startScriptedProvider((request) => {
    const user = request.messages.find((m) => m.role === 'user')
    const prompt = user ? textOf(user) : ''
    const entries = [...prompt.matchAll(/^### File (\d+): (\S+) /gm)]
    const usage = {
      prompt_tokens: Math.ceil(Buffer.byteLength(JSON.stringify(request.messages)) / 3),
      completion_tokens: 400,
    }
    maxInput = Math.max(maxInput, usage.prompt_tokens)
    if (!reporting(request)) {
      if (entries.length && !request.messages.some((m) => m.role === 'tool')) {
        for (const m of prompt.matchAll(/'line_(\d+_\d+)'/g)) {
          seen.add(m[1])
          deliveries++
        }
        return {
          toolCalls: [
            { name: 'readFile', arguments: { path: entries[0][2], startLine: 1, endLine: 3 } },
          ],
          usage,
        }
      }
      return { content: 'done', usage }
    }
    return {
      review: {
        summary: 'Synthetic assessment',
        walkthrough: [],
        candidates: [],
        ...statuses(
          entries.length,
          entries.map(([, id]) => Number(id)),
        ),
      },
      usage,
    }
  })
  let resume: ReviewCheckpoint | undefined
  const passes: Array<{ requests: number; tokens: number; files: number; lines: number }> = []
  try {
    for (let n = 0; n < 40; n++) {
      const index = provider.requests.length
      const cursors: Array<ReviewCheckpoint> = []
      const result = await runEffect(
        reviewWith(
          {
            cwd: repo.dir,
            base: 'main',
            head: 'feature',
            model: { baseUrl: provider.baseUrl, model: 'scripted', contextWindowTokens: 1_000_000 },
          },
          { budget: fixed, resume, onCheckpoint: (c) => cursors.push(c) },
        ),
      )
      const checkpoint = cursors[0]
      assert.equal(cursors.length, 1)
      assert.equal(checkpoint.totalFiles, count)
      assert.ok(checkpoint.reviewedLines > (resume?.reviewedLines ?? 0), 'No new lines completed')
      assert.ok(checkpoint.reviewedLines <= seen.size, 'Counted a line never sent to the model')
      const requests = provider.requests.length - index
      const tokens = (result.usage.inputTokens ?? 0) + (result.usage.outputTokens ?? 0)
      passes.push({
        requests,
        tokens,
        files: checkpoint.completedFiles,
        lines: checkpoint.reviewedLines,
      })
      assert.ok(requests <= fixed.maxRequests)
      assert.ok(tokens <= fixed.maxTokens)
      if (result.complete) {
        assert.ok(hasCompleteCoverage(result))
        assert.equal(checkpoint.canContinue, false)
        assert.equal(checkpoint.reviewedLines, count * lines)
        assert.equal(checkpoint.completedFiles, count)
        assert.equal(seen.size, count * lines)
        assert.equal(deliveries, seen.size, 'Reinvestigated previously completed lines')
        assert.ok(passes.length > 1)
        process.stdout.write(
          `${JSON.stringify({ name, expectedLines: count * lines, seen: seen.size, deliveries, maxInput, passes })}\n`,
        )
        return
      }
      assert.ok(!hasCompleteCoverage(result))
      assert.ok(checkpoint.canContinue)
      resume = structuredClone(checkpoint)
    }
    assert.fail('Continuation did not converge')
  } finally {
    await provider.close()
    repo.cleanup()
  }
}

await replay('wide', 320, 97)
await replay('over-file-and-diff-caps', 650, 100)
await replay('single-large-hunk', 1, 46_000)
