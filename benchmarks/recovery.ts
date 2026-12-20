import { reporting } from '../evals/scripted-provider'
// Offline regression for a large pass with two unusable responses and many
// incomplete assessments. The stub charges serialized input on every turn.
import { statuses } from '../evals/assessment'
import assert from 'node:assert/strict'
import { makeRepo } from '../evals/repo'
import { startScriptedProvider, textOf } from '../evals/scripted-provider'
import { reviewWith, runEffect } from '../packages/reviewer/src/index'
import { hasCompleteCoverage } from '../packages/core/src/index'

const files = Object.fromEntries(
  Array.from({ length: 319 }, (_, i) => [
    `src/feature${i % 7}/entry${i}.ts`,
    Array.from(
      { length: 62 + (i < 27 ? 1 : 0) },
      (_, n) => `export const flag_${i}_${n} = {active:true, label:'flag-${n}'}`,
    ).join('\n') + '\n',
  ]),
)
const repo = makeRepo({ base: { 'README.md': 'start\n' }, changes: [files] })
const seen = new Set<string>()
const gaps = new Set<string>()
const retries = new Set<string>()
let badTools = 0,
  emptyReplies = 0,
  omitted = 0
let calls = 0,
  tokens = 0
const provider = await startScriptedProvider((req) => {
  const usage = {
    prompt_tokens: Math.ceil(Buffer.byteLength(JSON.stringify(req)) / 3),
    completion_tokens: 400,
  }
  tokens += usage.prompt_tokens + usage.completion_tokens
  const text = req.messages
    .filter((m) => m.role === 'user')
    .map(textOf)
    .join('\n')
  const recovery = text.includes('## Focused follow-up')
  const entries = [...text.matchAll(/^### File (\d+): (\S+) /gm)]
  const reply = (ids: Array<number>) => ({
    usage,
    review: {
      summary: 'Checked',
      candidates: [],
      walkthrough: [],
      ...statuses(entries.length, ids),
    },
  })
  if (!entries.length) {
    return reply([])
  }
  const first = !reporting(req) && !req.messages.some((m) => m.role === 'tool')
  if (first) {
    if (!recovery) {
      calls++
    }
    for (const [, , path] of entries) {
      if (recovery) {
        assert.ok(gaps.has(path), 'Replayed a completed entry')
        assert.ok(!retries.has(path), 'Retried an entry twice')
        retries.add(path)
      } else {
        assert.ok(!seen.has(path), 'Duplicate initial delivery')
        seen.add(path)
        if (calls === 4 || calls === 14) {
          gaps.add(path)
        }
      }
    }
    if (!recovery && calls === 4) {
      badTools++
      return { usage, toolCalls: [{ name: 'searchCode', arguments: '{"literal":"unfinished"' }] }
    }
    return {
      usage,
      toolCalls: [
        { name: 'readFile', arguments: { path: entries[0][2], startLine: 1, endLine: 3 } },
      ],
    }
  }
  if (!recovery && calls === 14) {
    if (reporting(req)) {
      emptyReplies++
    }
    return { usage, content: '' }
  }
  const ids = entries.map(([, id]) => Number(id))
  if (!recovery && omitted < 29) {
    const n = Math.min(2, 29 - omitted)
    for (const [, , path] of entries.slice(0, n)) {
      gaps.add(path)
    }
    omitted += n
    return reply(ids.slice(n))
  }
  return reply(ids)
})
try {
  const result = await runEffect(
    reviewWith({
      cwd: repo.dir,
      base: 'main',
      head: 'feature',
      model: { model: 'scripted', baseUrl: provider.baseUrl, contextWindowTokens: 1_000_000 },
    }),
  )
  process.stdout.write(
    `${JSON.stringify({ initialGroups: calls, files: seen.size, omitted, badTools, emptyReplies, gaps: gaps.size, retried: retries.size, requests: provider.requests.length, tokens, coverage: result.coverage, complete: result.complete, reported: result.usage.reported })}\n`,
  )
  assert.equal(omitted, 29)
  assert.equal(badTools, 1)
  assert.equal(emptyReplies, 2)
  // Every recheck was a gap and none was rechecked twice (asserted in the stub). A gap can
  // also close in its own conversation, which may continue past the plan after a useful read.
  assert.ok(retries.size > 0 && retries.size <= gaps.size)
  assert.ok(hasCompleteCoverage(result))
  assert.equal(result.coverage?.reviewedLines, 19_805)
  assert.equal(result.coverage.filesCompleted, 319)
  assert.ok(provider.requests.length <= 100 && tokens <= 2_000_000)
  assert.equal(result.usage.inputTokens, null)
  // Empty text instead of a required tool call still has known usage.
  assert.equal(result.usage.reported?.missingRequests, 1)
} finally {
  await provider.close()
  repo.cleanup()
}
