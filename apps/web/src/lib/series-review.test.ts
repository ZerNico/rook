import { describe, expect, it, vi } from 'vitest'
import type { Review, ReviewResult } from '@rook/core'
import { makeReview } from '../test/factories'
import { assembleSeries } from './series-review'
import { anchorState } from './diff'

const patch = (path: string, body: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${body}\n`
const a = patch('a.ts', '@@ -1 +1 @@\n-previous\n+next')
const b = patch('b.ts', '@@ -0,0 +1 @@\n+value')
const finding = {
  path: 'a.ts',
  line: 1,
  severity: 'major' as const,
  title: 'Contract changed',
  explanation: 'Caller expects the old return type.',
  failureScenario: 'Missing key',
  evidence: ['a.ts:1'],
}
const result: ReviewResult = {
  complete: true,
  findings: [],
  walkthrough: [],
  summary: 'Checked',
  skipped: [],
  rejected: [],
  usage: { inputTokens: 40, outputTokens: 20, toolCalls: 1 },
}
const first = makeReview({
  id: 'first',
  phase: 'incomplete',
  diff: a + b,
  result: { ...result, complete: false, findings: [finding] },
  series: {
    pass: 1,
    completedFiles: 1,
    totalFiles: 2,
    reviewedLines: 2,
    priorFindings: 0,
    canContinue: false,
    nextId: 'last',
  },
})
const last = makeReview({
  id: 'last',
  phase: 'completed',
  result,
  diff: b,
  series: {
    pass: 2,
    completedFiles: 2,
    totalFiles: 2,
    reviewedLines: 3,
    priorFindings: 1,
    canContinue: false,
    previousId: 'first',
  },
})
const absent = () => undefined
const fail = async () => {
  throw new Error('unexpected network request')
}

describe('completed review series', () => {
  it('keeps distinct failures at the same anchor from a verification-only continuation', async () => {
    const another = { ...finding, failureScenario: 'An expired cache entry.' }
    const view = await assembleSeries(
      { ...last, diff: '', result: { ...result, findings: [another] } },
      () => first,
      fail,
    )
    expect(view.findings).toHaveLength(2)
  })

  it('uses the earliest complete capture once and brings forward verified findings', async () => {
    const load = vi.fn(async () => first)
    const view = await assembleSeries(last, () => ({ ...first, diff: undefined }), load)
    expect(load).toHaveBeenCalledExactlyOnceWith('first')
    expect(view.files.map((f) => f.path)).toEqual(['a.ts', 'b.ts'])
    expect(view.findings).toEqual([finding])
    expect(anchorState(view.files, finding.path, finding.line)).toBe('added')
    expect(last.result?.findings).toHaveLength(0)
  })
  it('distinguishes captured from reviewed lines and keeps the previous finding throughout a continuation', async () => {
    const stage = { requests: 1, toolCalls: 1, inputTokens: 10, outputTokens: 20 }
    const root = {
      ...first,
      result: {
        ...first.result!,
        coverage: {
          groupsPlanned: 2,
          groupsCompleted: 1,
          filesPlanned: 2,
          filesCompleted: 1,
          changedLines: 3,
          reviewedLines: 2,
          contextRetries: 0,
          contextWindowTokens: 32_768,
        },
        diagnostics: {
          stages: { investigation: stage, synthesis: stage, verification: stage },
          stops: [],
        },
      },
    }
    const ledger = { ...last.series!, completedFiles: 1, reviewedLines: 2 }
    for (const phase of ['queued', 'investigating', 'incomplete'] as const) {
      const current = {
        ...last,
        phase,
        series: ledger,
        diff: phase === 'queued' ? undefined : b,
        result: phase === 'incomplete' ? { ...result, complete: false } : undefined,
      }
      const view = await assembleSeries(current, () => root, fail)
      expect(view.files.map((file) => file.path)).toEqual(['a.ts', 'b.ts'])
      expect(view.totalLines).toBe(3)
      expect(view.findings).toEqual([finding])
    }
  })
  it('never invents the line denominator for a partially captured large PR', async () => {
    const open = {
      ...last,
      phase: 'incomplete' as const,
      result: { ...result, complete: false },
      series: { ...last.series!, totalFiles: 6, completedFiles: 2, reviewedLines: 3 },
    }
    const view = await assembleSeries(open, () => ({ ...first, diff: a }), fail)
    expect(view.files).toHaveLength(2)
    expect(view.totalLines).toBeUndefined()
    await expect(
      assembleSeries({ ...open, series: { ...open.series, reviewedLines: 99 } }, () => first, fail),
    ).rejects.toThrow('saved passes')
  })
  it('stitches a split hunk and preserves repeated text at distinct old and new coordinates', async () => {
    const root = { ...first, diff: patch('a.ts', '@@ -1,2 +1,2 @@\n-old\n+new\n unchanged') }
    const end = {
      ...last,
      series: { ...last.series!, totalFiles: 1, completedFiles: 1, reviewedLines: 5 },
      diff: patch('a.ts', '@@ -2,2 +2,3 @@\n unchanged\n-old\n+new\n+new'),
    }
    const view = await assembleSeries(end, () => root, fail)
    const [file] = view.files
    expect(file).toMatchObject({ additions: 3, deletions: 2 })
    expect(file.hunks.map((h) => h.header)).toEqual(['@@ -1,2 +1,2 @@', '@@ -3,1 +3,2 @@'])
    expect(file.hunks.flatMap((h) => h.lines.map((l) => [l.kind, l.oldNo, l.newNo]))).toEqual([
      ['del', 1, undefined],
      ['add', undefined, 1],
      ['ctx', 2, 2],
      ['del', 3, undefined],
      ['add', undefined, 3],
      ['add', undefined, 4],
    ])
  })
  it('loads missing history, including a pass not in the snapshot, without duplicating overlaps', async () => {
    const middle = makeReview({
      id: 'middle',
      phase: 'incomplete',
      result: { ...result, complete: false, findings: [finding] },
      series: { ...first.series!, pass: 2, previousId: first.id },
      diff: a + b,
    })
    const load = vi.fn(async (id: string) => (id === 'first' ? { ...first, diff: a } : middle))
    const view = await assembleSeries(
      { ...last, series: { ...last.series!, pass: 3, previousId: 'middle', priorFindings: 2 } },
      absent,
      load,
    )
    expect(load).toHaveBeenCalledTimes(2)
    expect(view.files).toHaveLength(2)
    expect(view.findings).toHaveLength(1)
  })
  it.each<[string, Partial<Review>]>([
    ['different repository', { repo: 'another/repo' }],
    ['different head', { pr: { ...first.pr, headSha: 'different' } }],
    ['different base', { pr: { ...first.pr, baseSha: 'different' } }],
    ['wrong PR', { pr: { ...first.pr, number: 555 } }],
    ['missing patch', { diff: '' }],
    ['wrong pass number', { series: { ...first.series!, pass: 4 } }],
    ['cycle', { series: { ...first.series!, previousId: 'last' } }],
    ['missing findings', { result: { ...result, complete: false } }],
    ['missing lines', { diff: patch('a.ts', '@@ -0,0 +1 @@\n+next') }],
  ])('does not present an incomplete history as whole: %s', async (_, override) => {
    await expect(assembleSeries(last, () => ({ ...first, ...override }), fail)).rejects.toThrow(
      'saved passes',
    )
  })
})
