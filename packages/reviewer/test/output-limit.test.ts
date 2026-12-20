// Offline regressions for replies that run into the output limit: the limit grows when nobody
// fixed it, and previously reported findings survive a failed or interrupted finish.
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatRequest, Script } from '../../../evals/scripted-provider'
import { reviewWith, runEffect } from '../src/index'
import { CANDIDATE_LIMITS, boundCandidate, looksCut } from '../src/candidates'
import { acceptReply, growReply, makeContextBudget, refuseReply, replyLimit } from '../src/context'
import { modelLimits, replyCeiling } from '../src/model'
import { COMPACT_INVESTIGATOR, INVESTIGATOR_SYSTEM, VERIFIER_SYSTEM } from '../src/prompts'
import { reporting, makeRepo, planned, startScriptedProvider, textOf } from './helpers'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn()
  }
})

// A type alias, not an interface, so a candidate is plain JSON for a scripted reply.
type Issue = {
  path: string
  line: number
  title: string
  severity: 'major'
  trigger: string
  consequence: string
  explanation: string
  evidence: Array<string>
  suggestion: string | null
}

const issue = (i: number, over: Partial<Issue> = {}): Issue => ({
  path: 'src/values.ts',
  line: i + 1,
  title: `Issue number ${i} breaks value ${i}`,
  severity: 'major',
  trigger: 'Any call.',
  consequence: 'Wrong value.',
  explanation: 'It changed.',
  evidence: [`src/values.ts:${i + 1} computes v${i}`],
  suggestion: null,
  ...over,
})

describe('cut structured verdicts', () => {
  it('tells an unfinished answer from one that is only invalid', () => {
    expect(looksCut('')).toBe(true)
    expect(looksCut('   ')).toBe(true)
    expect(looksCut('{"candidates":[{"path":"a')).toBe(true)
    expect(looksCut('{"candidates":"none"}')).toBe(false)
    expect(looksCut('```json\n{"candidates":[]}\n```')).toBe(false)
    // A syntax error in an answer that ends where its JSON ends is not a cut.
    expect(looksCut('{"candidates":[],}')).toBe(false)
    expect(looksCut('{"candidates":[{"path":"a"},],"summary":"x"}')).toBe(false)
    expect(looksCut('{"summary": "x" "notes": []}')).toBe(false)
    expect(looksCut('The change looks fine to me.')).toBe(false)
    // Cut between two values, inside an escape, or before a fence closes.
    expect(looksCut('{"candidates":[],"summary":"x"')).toBe(true)
    expect(looksCut('{"summary":"a \\')).toBe(true)
    expect(looksCut('```json\n{"candidates":[')).toBe(true)
  })
})

describe('candidate bounds', () => {
  it('leaves a short candidate as it is', () => {
    expect(boundCandidate(issue(0))).toEqual(issue(0))
  })

  it('cuts long fields at a sentence or a word and drops a suggestion that is too long', () => {
    const sentences = Array.from({ length: 80 }, (_, i) => `Sentence number ${i} says a thing.`)
    const long = boundCandidate(
      issue(0, {
        title: 'T'.repeat(500),
        trigger: 'word '.repeat(400),
        explanation: sentences.join(' '),
        evidence: Array.from({ length: 9 }, (_, i) => `src/values.ts:${i + 1} ${'x'.repeat(900)}`),
        suggestion: 's'.repeat(CANDIDATE_LIMITS.suggestion + 1),
      }),
    )
    expect(long.title.length).toBeLessThanOrEqual(CANDIDATE_LIMITS.title + 4)
    expect(long.trigger.length).toBeLessThanOrEqual(CANDIDATE_LIMITS.trigger + 4)
    expect(long.trigger.endsWith('word ...')).toBe(true)
    expect(long.explanation.length).toBeLessThanOrEqual(CANDIDATE_LIMITS.explanation)
    expect(long.explanation.endsWith('says a thing.')).toBe(true)
    expect(long.evidence).toHaveLength(CANDIDATE_LIMITS.evidenceEntries)
    // The location at the start of an entry survives the cut.
    expect(long.evidence[0]?.startsWith('src/values.ts:1 ')).toBe(true)
    expect(long.suggestion).toBeNull()
  })
})

const route = { baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }
const budgetOf = (config: Parameters<typeof modelLimits>[0]) =>
  makeContextBudget(modelLimits(config), replyCeiling(config))

describe('reply limit growth', () => {
  it('sends the reserve until a reply is cut, then what the window leaves free', () => {
    const ctx = budgetOf(route)
    expect(replyLimit(ctx, 2000)).toBe(4096)
    expect(replyLimit(ctx, 20_000)).toBe(4096)
    // A short request: the cut opens the free room, and the reserve stays as it is.
    expect(growReply(ctx, 2000)).toBe(true)
    expect(ctx.limits.maxOutputTokens).toBe(4096)
    expect(replyLimit(ctx, 2000)).toBe(16_384)
    // 32768 less two safety margins of 1639 and the request.
    expect(replyLimit(ctx, 20_000)).toBe(9490)
    expect(replyLimit(ctx, 27_000)).toBe(4096)
  })

  it('doubles the reserve once when the window has no free room for the request', () => {
    const ctx = budgetOf(route)
    const before = ctx.inputLimit
    expect(growReply(ctx, 26_000)).toBe(true)
    expect(ctx.limits.maxOutputTokens).toBe(8192)
    expect(ctx.inputLimit).toBe(before - 4096)
    // An initial prompt sized for the old limit still fits.
    expect(ctx.initialTarget).toBeLessThanOrEqual(ctx.inputLimit)
    expect(replyLimit(ctx, 26_000)).toBe(8192)
    // A quarter of the assumed window is the most the reserve takes.
    expect(growReply(ctx, 26_000)).toBe(false)
    expect(ctx.limits.maxOutputTokens).toBe(8192)
  })

  it('does not ask again when the cut request would get no larger limit', () => {
    const ctx = budgetOf(route)
    expect(growReply(ctx, 2000)).toBe(true)
    // Already at the most one request may ask for.
    expect(growReply(ctx, 2000)).toBe(false)
    expect(ctx.limits.maxOutputTokens).toBe(4096)
  })

  it('goes back for good when the provider refuses a larger limit', () => {
    const ctx = budgetOf(route)
    const before = ctx.inputLimit
    expect(growReply(ctx, 26_000)).toBe(true)
    expect(refuseReply(ctx, replyLimit(ctx, 26_000))).toBe(true)
    expect(ctx.limits.maxOutputTokens).toBe(4096)
    expect(ctx.inputLimit).toBe(before)
    expect(replyLimit(ctx, 2000)).toBe(4096)
    expect(growReply(ctx, 2000)).toBe(false)
    expect(growReply(ctx, 26_000)).toBe(false)
    // A failure at a limit the provider already answered is not a refusal of the limit.
    expect(refuseReply(ctx, 4096)).toBe(false)
  })

  it('keeps a larger limit the provider answered when it refuses a still larger one', () => {
    const ctx = budgetOf(route)
    expect(growReply(ctx, 26_000)).toBe(true)
    acceptReply(ctx, 8192)
    expect(replyLimit(ctx, 2000)).toBe(16_384)
    expect(refuseReply(ctx, 16_384)).toBe(true)
    expect(ctx.limits.maxOutputTokens).toBe(8192)
    expect(replyLimit(ctx, 2000)).toBe(8192)
  })

  it('never passes a limit the operator set', () => {
    const ctx = budgetOf({ ...route, maxOutputTokens: 4096, contextWindowTokens: 200_000 })
    expect(growReply(ctx, 2000)).toBe(false)
    expect(ctx.limits.maxOutputTokens).toBe(4096)
    expect(replyLimit(ctx, 2000)).toBe(4096)
  })

  it('uses what the provider reports from the start, without a try', () => {
    const reported = budgetOf({
      ...route,
      detectedLimits: { contextWindowTokens: 200_000, maxOutputTokens: 64_000 },
    })
    expect(reported.limits.maxOutputTokens).toBe(16_384)
    expect(replyLimit(reported, 2000)).toBe(64_000)
    expect(growReply(reported, 2000)).toBe(false)
    const small = budgetOf({
      ...route,
      detectedLimits: { contextWindowTokens: 32_768, maxOutputTokens: 64_000 },
    })
    expect(small.limits.maxOutputTokens).toBe(4096)
    // Free room is used from the first request.
    expect(replyLimit(small, 2000)).toBe(16_384)
    expect(replyLimit(small, 26_000)).toBe(4096)
    expect(growReply(small, 26_000)).toBe(true)
    expect(small.limits.maxOutputTokens).toBe(8192)
    // The provider stated its maximum, so a failure is not read as a refusal of the limit.
    expect(refuseReply(small, 8192)).toBe(false)
    // A provider maximum below the reserve stays the limit.
    const tiny = budgetOf({ ...route, detectedLimits: { maxOutputTokens: 2048 } })
    expect(tiny.limits.maxOutputTokens).toBe(2048)
    expect(replyLimit(tiny, 2000)).toBe(2048)
    expect(growReply(tiny, 2000)).toBe(false)
  })

  it('grows a default reserve on an operator window in steps up to the ceiling', () => {
    const ctx = budgetOf({ ...route, contextWindowTokens: 200_000 })
    // 200000 less two safety margins of 10000 leaves 180000 tokens for request and reply.
    expect(growReply(ctx, 176_000)).toBe(true)
    expect(ctx.limits.maxOutputTokens).toBe(8192)
    expect(growReply(ctx, 176_000)).toBe(true)
    expect(ctx.limits.maxOutputTokens).toBe(16_384)
    expect(growReply(ctx, 176_000)).toBe(false)
  })
})

const VALUES = Array.from({ length: 10 }, (_, i) => `export const v${i} = compute(${i})`).join('\n')

const valuesRepo = () =>
  makeRepo({
    base: { 'src/values.ts': 'export const v = 1\n' },
    changes: [{ 'src/values.ts': `${VALUES}\n` }],
  })

const isVerifier = (req: ChatRequest) =>
  textOf(req.messages[0] ?? { role: 'system' }).includes('independent verifier')
/** A change large enough that half of it is still worth a conversation. */
const LAST = 239
const LARGE = Array.from({ length: LAST + 1 }, (_, i) => `export const v${i} = compute(${i})`)
const largeRepo = () =>
  makeRepo({
    base: { 'src/values.ts': 'export const v = 1\n' },
    changes: [{ 'src/values.ts': `${LARGE.join('\n')}\n` }],
  })

const run = async (
  script: Script,
  model: Record<string, number> = {},
  repo: ReturnType<typeof makeRepo> = valuesRepo(),
  options: Parameters<typeof reviewWith>[1] = {},
) => {
  const provider = await startScriptedProvider(script)
  cleanup.push(() => provider.close(), repo.cleanup)
  const progress: Array<string> = []
  const result = await runEffect(
    reviewWith(
      {
        cwd: repo.dir,
        base: 'main',
        head: 'feature',
        model: { baseUrl: provider.baseUrl, model: 'scripted', ...model },
        onProgress: (p) => progress.push(p.message),
      },
      options,
    ),
  )
  const stops = (result.diagnostics?.stops ?? []).map((s) => `${s.stage}:${s.code}`)
  return { provider, result, progress, stops }
}

describe('a reply cut during the tool rounds', () => {
  it('does not grow the model reserve when the remaining budget capped the reply', async () => {
    const normal = planned({})
    const { progress, provider, result } = await run(
      (req, i) =>
        i < 5
          ? {
              toolCalls: [
                {
                  name: 'readFile',
                  arguments: { path: 'src/values.ts', startLine: i + 1, endLine: i + 1 },
                },
              ],
              usage: { prompt_tokens: 3500, completion_tokens: 2600 },
            }
          : i === 5
            ? { content: '', cut: true }
            : normal(req, i),
      {},
      valuesRepo(),
      { budget: { maxTokens: 50_000 } },
    )
    expect(reporting(provider.requests[5])).toBe(false)
    expect(provider.requests[5].max_tokens).toBeLessThan(4096)
    expect(progress.join(' ')).not.toContain('the next one may use')
    expect(result.complete).toBe(true)
  })

  it('asks again with a larger limit when nobody fixed it, and loses nothing', async () => {
    const finish = planned({
      final: { summary: 'Values.', walkthrough: [], candidates: [issue(0)] },
    })
    let first = true
    const { provider, result, progress, stops } = await run((req, i) => {
      if (first && !isVerifier(req) && !reporting(req)) {
        first = false
        // What a model that spends its whole reply on reasoning returns: nothing, cut.
        return { content: '', cut: true }
      }
      return finish(req, i)
    })
    // A small request leaves the window free, so the next replies may use the reply maximum.
    expect(provider.requests.map((r) => r.max_tokens)).toEqual([
      4096, 16_384, 16_384, 16_384, 16_384,
    ])
    // The cut reply is not part of the conversation that continued.
    const again = provider.requests[1]
    expect(again?.messages.filter((m) => m.role === 'assistant')).toEqual([])
    expect(result.complete).toBe(true)
    expect(result.findings.map((f) => f.title)).toEqual(['Issue number 0 breaks value 0'])
    expect(stops).toEqual([])
    expect(progress).toContainEqual(
      'A model reply was cut at its length limit, so the next one may use up to 16384 tokens',
    )
  })

  it('keeps a limit the operator set and reports the cut reply', async () => {
    const finish = planned({
      final: {
        summary: 'Values.',
        walkthrough: [],
        candidates: [issue(0)],
        files: [{ id: 1, status: 'open' }],
      },
    })
    let first = true
    const { provider, stops, progress } = await run(
      (req, i) => {
        if (first && !isVerifier(req) && !reporting(req)) {
          first = false
          return { content: '', cut: true }
        }
        return finish(req, i)
      },
      { maxOutputTokens: 4096 },
    )
    expect(new Set(provider.requests.map((r) => r.max_tokens))).toEqual(new Set([4096]))
    // Ten changed lines are too few to split, so the group is looked at a second time.
    expect(progress).toContainEqual(
      expect.stringContaining('because the model reply hit its length limit'),
    )
    expect(stops).toContain('investigation:output')
  })

  it('goes back to the old limit when the provider refuses the larger one', async () => {
    const finish = planned({
      final: { summary: 'Values.', walkthrough: [], candidates: [issue(0)] },
    })
    let cuts = 0
    const { provider, result } = await run((req, i) => {
      if ((req.max_tokens ?? 0) > 4096) {
        return { status: 400, body: { error: { message: 'max_tokens is too large' } } }
      }
      if (!isVerifier(req) && !reporting(req) && cuts++ < 2) {
        return { content: '', cut: true }
      }
      return finish(req, i)
    })
    const limits = provider.requests.map((r) => r.max_tokens)
    // One try with the larger limit, then the old one for the rest of the review, also after
    // the second cut reply.
    expect(limits.slice(0, 3)).toEqual([4096, 16_384, 4096])
    expect(limits.filter((n) => n !== 4096)).toHaveLength(1)
    expect(result.findings.map((f) => f.title)).toEqual(['Issue number 0 breaks value 0'])
  })
})

const report = (i: number) => ({ name: 'reportFinding', arguments: issue(i) })
const finish = {
  name: 'finishReview',
  arguments: {
    summary: 'Values.',
    files: [{ id: 1, status: 'checked' }],
    walkthrough: [],
    notes: [],
  },
}
const twoThenCut = (req: ChatRequest) =>
  req.messages.some((m) => m.role === 'tool')
    ? { content: '', cut: true }
    : { toolCalls: [report(0), report(1)] }

const contextRepo = () =>
  makeRepo({
    base: { 'src/values.ts': 'const input = read()\nexport const v = safe(input)\n' },
    changes: [{ 'src/values.ts': 'const input = read()\nexport const v = input.name\n' }],
  })
const misplaced = issue(0, {
  title: 'Missing value throws',
  evidence: ['src/values.ts:1 read can return null'],
})
const anchored = (line: number) => ({ name: 'reportFinding', arguments: { ...misplaced, line } })

describe('tool-only reporting', () => {
  it('does not parse a schema-valid review in assistant text', async () => {
    const text = JSON.stringify({ ...finish.arguments, candidates: [issue(0)] })
    await expect(run(() => ({ content: text }))).rejects.toThrow(/did not call finishReview/)
  })

  it('does not accept an assessment alongside reads whose results are not available yet', async () => {
    const { provider, result } = await run((_, i) =>
      i === 0
        ? { toolCalls: [{ name: 'readFile', arguments: { path: 'src/values.ts' } }, finish] }
        : { toolCalls: [finish] },
    )
    expect(provider.requests).toHaveLength(2)
    expect(
      provider.requests[1].messages.some(
        (m) => m.role === 'tool' && textOf(m).includes('compute(0)'),
      ),
    ).toBe(true)
    expect(result.complete).toBe(true)
  })

  it('retains a valid earlier report even when the next tool arguments are invalid', async () => {
    const verify = planned({})
    const { result } = await run((req, i) =>
      isVerifier(req)
        ? verify(req, i)
        : i === 0
          ? { toolCalls: [report(0)] }
          : { toolCalls: [{ name: 'finishReview', arguments: '{"files": [' }] },
    )
    expect(result.findings.map((f) => f.line)).toEqual([1])
    expect(result.complete).toBe(false)
    expect(result.coverage?.reviewedLines).toBe(0)
  })

  it('never promotes an unverified report when only the finish request fits', async () => {
    const { provider, result } = await run(
      () => ({ toolCalls: [report(0), finish] }),
      {},
      valuesRepo(),
      { budget: { maxRequests: 1 } },
    )
    expect(provider.requests).toHaveLength(1)
    expect(result.coverage).toMatchObject({ filesCompleted: 1, unverified: 1 })
    expect(result.findings).toEqual([])
    expect(result.complete).toBe(false)
  })

  it.each(['anchor', 'evidence', 'trigger'])(
    'lets an early report repair a bad %s in the same conversation',
    async (kind) => {
      const verify = planned({})
      const bad = issue(
        0,
        kind === 'anchor'
          ? { line: 999 }
          : kind === 'evidence'
            ? { evidence: ['no location'] }
            : { trigger: '  ' },
      )
      const { result, provider } = await run((req, i) => {
        if (isVerifier(req)) {
          return verify(req, i)
        }
        if (i === 0) {
          return { toolCalls: [{ name: 'reportFinding', arguments: bad }] }
        }
        const feedback = req.messages
          .filter((m) => m.role === 'tool')
          .map(textOf)
          .join(' ')
        return feedback.includes('Report again')
          ? { toolCalls: [report(0), finish] }
          : { toolCalls: [finish] }
      })
      expect(result.findings.map((f) => f.line)).toEqual([1])
      expect(result.findings[0].failureScenario).toBe('Any call. Wrong value.')
      expect(provider.requests.filter((r) => !isVerifier(r))).toHaveLength(2)
      expect(provider.requests.filter(isVerifier)).toHaveLength(2)
      expect(result.rejected).toHaveLength(1)
    },
  )

  it.each([false, true])(
    'lets a final report correct a context line without repeating the assessment (direct: %s)',
    async (direct) => {
      const verify = planned({})
      const { provider, result } = await run(
        (req, i) => {
          if (isVerifier(req)) {
            return verify(req, i)
          }
          if (!direct && !reporting(req)) {
            return { content: 'done' }
          }
          if (req.messages.some((m) => m.role === 'tool' && textOf(m).includes('Not queued'))) {
            return { toolCalls: [anchored(2)] }
          }
          return { toolCalls: [anchored(1), finish] }
        },
        {},
        contextRepo(),
      )
      const calls = provider.requests.filter((req) => !isVerifier(req))
      expect(calls).toHaveLength(direct ? 2 : 3)
      expect(reporting(calls.at(-1)!)).toBe(true)
      expect(provider.requests.filter(isVerifier)).toHaveLength(2)
      expect(result.findings).toMatchObject([{ line: 2, title: misplaced.title }])
      expect(result.summary).toBe('Values.')
      expect(result.complete).toBe(true)
      expect(result.coverage?.reviewedLines).toBe(2)
      expect(result.rejected).toEqual([])
    },
  )

  it.each(['unrelated', 'cut', 'unchanged', 'failure', 'malformed', 'new-finish'] as const)(
    'preserves the first assessment if an anchor correction is %s',
    async (kind) => {
      const { result, provider } = await run(
        (req, i) => {
          if (!i) {
            return { toolCalls: [anchored(1), finish] }
          }
          if (kind === 'failure') {
            return { status: 400, body: { error: { message: 'not available' } } }
          }
          if (kind === 'malformed') {
            return { content: 'line 2' }
          }
          if (kind === 'new-finish') {
            return {
              toolCalls: [
                {
                  name: 'finishReview',
                  arguments: { ...finish.arguments, summary: 'Replace it', files: [] },
                },
              ],
            }
          }
          if (kind === 'cut') {
            return { toolCalls: [anchored(2)], cut: true }
          }
          return { toolCalls: [kind === 'unrelated' ? report(1) : anchored(1)] }
        },
        {},
        contextRepo(),
      )
      expect(provider.requests).toHaveLength(2)
      expect(result.summary).toBe('Values.')
      expect(result.complete).toBe(true)
      expect(result.findings).toEqual([])
      expect(result.rejected).toHaveLength(1)
      expect(result.usage.toolCalls).toBe(0)
      expect(result.diagnostics?.stops ?? []).toEqual([])
    },
  )

  it('does not retry a context line that already received feedback before the finish', async () => {
    const { provider, result } = await run(
      (_req, i) => ({ toolCalls: i === 0 ? [anchored(1)] : [finish] }),
      {},
      contextRepo(),
    )
    expect(provider.requests).toHaveLength(2)
    expect(result.rejected).toHaveLength(1)
    expect(result.findings).toEqual([])
  })

  it('allows only a line correction and leaves the verdict to an independent verifier', async () => {
    const verify = planned({ verdict: 'rejected' })
    const { result, provider } = await run(
      (req, i) => {
        if (isVerifier(req)) {
          return verify(req, i)
        }
        if (!i) {
          return { toolCalls: [anchored(1), finish] }
        }
        return {
          toolCalls: [
            {
              name: 'reportFinding',
              arguments: {
                ...misplaced,
                line: 2,
                severity: 'critical',
                evidence: ['src/values.ts:2 changed evidence'],
                suggestion: 'changed suggestion',
              },
            },
          ],
        }
      },
      {},
      contextRepo(),
    )
    const request = provider.requests.find(isVerifier)!.messages.map(textOf).join(' ')
    expect(request).toContain('read can return null')
    expect(request).not.toContain('changed evidence')
    expect(request).not.toContain('changed suggestion')
    expect(result.findings).toEqual([])
    expect(result.rejected[0].reason).toContain('Ruled out')
  })

  it.each([
    { maxVerifications: 1 },
    { maxRequests: 4 },
    { maxTokens: 45_000 },
    { wallSeconds: 100 },
  ])(
    'protects the full check of existing reports before an optional repair: %j',
    async (budget) => {
      const verify = planned({})
      const { result, provider } = await run(
        (req, i) =>
          isVerifier(req) ? verify(req, i) : { toolCalls: [report(1), anchored(1), finish] },
        {},
        contextRepo(),
        { budget },
      )
      expect(provider.requests.filter((req) => !isVerifier(req))).toHaveLength(1)
      expect(provider.requests.filter(isVerifier)).toHaveLength(2)
      expect(result.complete).toBe(true)
      expect(result.findings).toMatchObject([{ title: issue(1).title }])
    },
  )

  it('does not request a second correction when a final batch already contains the fix', async () => {
    const verify = planned({})
    const { result, provider } = await run(
      (req, i) =>
        isVerifier(req) ? verify(req, i) : { toolCalls: [anchored(1), anchored(2), finish] },
      {},
      contextRepo(),
    )
    expect(provider.requests.filter((req) => !isVerifier(req))).toHaveLength(1)
    expect(result.findings).toMatchObject([{ line: 2, title: misplaced.title }])
  })

  it('skips the repair if changing the line could not produce a usable report', async () => {
    const bad = { name: 'reportFinding', arguments: { ...misplaced, evidence: ['no location'] } }
    const { provider, result } = await run(() => ({ toolCalls: [bad, finish] }), {}, contextRepo())
    expect(provider.requests).toHaveLength(1)
    expect(result.rejected[0].reason).toContain('none of its evidence')
  })

  it('will not pick between two different proposed additions for the same failure', async () => {
    const repo = makeRepo({
      base: { 'src/values.ts': 'const input = read()\n' },
      changes: [{ 'src/values.ts': 'const input = read()\ninput.name\ninput.name.length\n' }],
    })
    const { result, provider } = await run(
      (_req, i) => ({ toolCalls: i === 0 ? [anchored(1), finish] : [anchored(2), anchored(3)] }),
      {},
      repo,
    )
    expect(provider.requests).toHaveLength(2)
    expect(result.findings).toEqual([])
    expect(result.rejected).toHaveLength(1)
  })

  it('never retries a bad anchor when only the finish fits', async () => {
    const { result, provider } = await run(
      () => ({ toolCalls: [anchored(1), finish] }),
      {},
      contextRepo(),
      { budget: { maxRequests: 1 } },
    )
    expect(provider.requests).toHaveLength(1)
    expect(result.complete).toBe(true)
    expect(result.findings).toEqual([])
    expect(result.rejected).toHaveLength(1)
  })

  it('does not tell the model an invalid repeated anchor was recorded', async () => {
    const invalid = { name: 'reportFinding', arguments: issue(0, { line: 999 }) }
    const { result, provider } = await run((_req, i) => ({
      toolCalls: i === 0 ? [invalid, invalid] : [finish],
    }))
    const replies = provider.requests[1].messages.filter((m) => m.role === 'tool').map(textOf)
    expect(replies).toHaveLength(2)
    for (const reply of replies) {
      expect(reply).toContain('Not queued')
    }
    expect(result.rejected).toHaveLength(1)
    expect(result.findings).toHaveLength(0)
  })

  it('accepts a direct finish, without spending another request', async () => {
    const { result, provider } = await run(() => ({ toolCalls: [finish] }))
    expect(result.complete).toBe(true)
    expect(provider.requests).toHaveLength(1)
    expect(provider.requests[0].response_format).toBeUndefined()
  })

  it('records a finding with a read and accepts the next finish without echoing the issue', async () => {
    const verify = planned({})
    const { result, provider } = await run((req, i) =>
      isVerifier(req)
        ? verify(req, i)
        : i === 0
          ? { toolCalls: [report(0), { name: 'readFile', arguments: { path: 'src/values.ts' } }] }
          : { toolCalls: [finish] },
    )
    const reads = provider.requests.filter((r) => !isVerifier(r))
    expect(reads).toHaveLength(2)
    expect(reads[1].messages.filter((m) => m.role === 'tool')).toHaveLength(2)
    expect(result.findings.map((f) => f.line)).toEqual([1])
    expect(result.complete).toBe(true)
    for (const r of provider.requests.filter(isVerifier)) {
      expect(r.tools?.map((t) => t.function.name) ?? []).not.toContain('reportFinding')
      expect(r.tools?.map((t) => t.function.name) ?? []).not.toContain('finishReview')
    }
  })

  it('keeps earlier reports through a cut, but never credits a cut finish', async () => {
    const verify = planned({})
    const { result } = await run(
      (req, i) =>
        isVerifier(req)
          ? verify(req, i)
          : i === 0
            ? { toolCalls: [report(0)] }
            : { toolCalls: [finish], cut: true },
      { maxOutputTokens: 4096 },
    )
    expect(result.findings.map((f) => f.line)).toEqual([1])
    expect(result.complete).toBe(false)
    expect(result.coverage?.reviewedLines).toBe(0)
  })

  it('never counts a report without a finish as evidence of coverage', async () => {
    const verify = planned({})
    const { result } = await run((req, i) =>
      isVerifier(req) ? verify(req, i) : { toolCalls: [report(0)] },
    )
    expect(result.findings).toHaveLength(1)
    expect(result.complete).toBe(false)
    expect(result.coverage?.reviewedLines).toBe(0)
  })

  it('keeps a report when a later request fails at the provider', async () => {
    const verify = planned({})
    const { result } = await run((req, i) =>
      isVerifier(req)
        ? verify(req, i)
        : i === 0
          ? { toolCalls: [report(0)] }
          : { status: 400, body: { error: { message: 'unavailable' } } },
    )
    expect(result.findings.map((f) => f.line)).toEqual([1])
    expect(result.complete).toBe(false)
  })

  it('rejects duplicate finishes on a reporting-only turn', async () => {
    await expect(
      run((req) => (reporting(req) ? { toolCalls: [finish, finish] } : { content: 'Done' })),
    ).rejects.toThrow(/one finishReview/)
  })

  it('can report separately when the gateway only allows a single call per turn', async () => {
    const verify = planned({})
    const { result, provider } = await run((req, i) =>
      isVerifier(req)
        ? verify(req, i)
        : !reporting(req)
          ? { content: 'done' }
          : { toolCalls: [i === 1 ? report(2) : finish] },
    )
    expect(provider.requests.filter(reporting)).toHaveLength(2)
    expect(result.findings.map((f) => f.line)).toEqual([3])
    expect(result.complete).toBe(true)
  })

  it('keeps reports across a larger retry, without requesting a second list', async () => {
    const verify = planned({})
    const { result, provider } = await run((req, i) =>
      isVerifier(req)
        ? verify(req, i)
        : i === 0
          ? { toolCalls: [report(0)] }
          : i === 1
            ? { content: '', cut: true }
            : { toolCalls: [report(0), report(1), finish] },
    )
    expect(provider.requests.filter((r) => !isVerifier(r)).map((r) => r.max_tokens)).toEqual([
      4096, 4096, 16_384,
    ])
    expect(result.findings.map((f) => f.line)).toEqual([1, 2])
    expect(result.rejected).toEqual([])
  })

  it('does not drop a valid report after a report with invalid evidence', async () => {
    const verify = planned({})
    const { result } = await run((req, i) =>
      isVerifier(req)
        ? verify(req, i)
        : {
            toolCalls: [
              { name: 'reportFinding', arguments: issue(0, { evidence: ['src/values.ts:888'] }) },
              report(0),
              finish,
            ],
          },
    )
    expect(result.findings).toHaveLength(1)
    expect(result.rejected[0]?.reason).toContain('past the end')
  })

  it('validates each report before verification and has no six-issue cutoff', async () => {
    const verify = planned({})
    const { result, provider } = await run((req, i) =>
      isVerifier(req)
        ? verify(req, i)
        : { toolCalls: [...Array.from({ length: 10 }, (_, i) => report(i)), finish] },
    )
    expect(result.findings).toHaveLength(10)
    expect(provider.requests.filter((r) => !isVerifier(r))).toHaveLength(1)
    expect(provider.requests.filter((r) => isVerifier(r) && r.response_format)).toHaveLength(10)
  })
})

/** Whether a conversation is about the whole large file, not a part of it. */
const whole = (req: ChatRequest) => {
  const first = textOf(req.messages.find((m) => m.role === 'user') ?? { role: 'user' })
  return first.includes('compute(0)') && first.includes(`compute(${LAST})`)
}

describe('a group whose replies stay cut', () => {
  it('is reviewed again in smaller groups and completes', async () => {
    const pieces = planned({
      final: { summary: 'Values.', walkthrough: [], candidates: [issue(0)] },
    })
    const { provider, result, progress, stops } = await run(
      (req, i) =>
        // Every reply about the whole file is spent on reasoning. Half of it gets an answer.
        !isVerifier(req) && whole(req) ? { content: '', cut: true } : pieces(req, i),
      { maxOutputTokens: 4096 },
      largeRepo(),
    )
    expect(progress).toContainEqual(
      expect.stringMatching(
        /^Split group 1 into \d smaller groups because the model’s replies were cut at the length limit$/,
      ),
    )
    const investigations = provider.requests.filter((r) => !isVerifier(r))
    expect(investigations.some((r) => !whole(r))).toBe(true)
    // The limit the operator set is never passed.
    expect(new Set(provider.requests.map((r) => r.max_tokens))).toEqual(new Set([4096]))
    expect(result.complete).toBe(true)
    expect(result.coverage?.groupsPlanned).toBeGreaterThan(1)
    expect(result.coverage?.groupsCompleted).toBe(result.coverage?.groupsPlanned)
    expect(result.findings.map((f) => f.title)).toEqual(['Issue number 0 breaks value 0'])
    expect(stops).toEqual([])
  })

  it('keeps the candidates the cut conversation finished', async () => {
    const none = planned({ final: { summary: 'Values.', walkthrough: [], candidates: [] } })
    const again = planned({
      final: { summary: 'Values.', walkthrough: [], candidates: [issue(0)] },
    })
    const { result } = await run(
      (req, i) => {
        if (isVerifier(req) || !whole(req)) {
          // The smaller group that holds the first line reports issue 0 again.
          const first = textOf(req.messages.find((m) => m.role === 'user') ?? { role: 'user' })
          return first.includes('compute(0)') && !first.includes('Cross-part check')
            ? again(req, i)
            : none(req, i)
        }
        // The whole file reports two candidates before the next reply is cut.
        return twoThenCut(req)
      },
      { maxOutputTokens: 4096 },
      largeRepo(),
    )
    // Issue 0 comes back from a smaller group and counts once. Issue 1 only the cut answer had.
    expect(result.findings.map((f) => f.line).sort((a, b) => a - b)).toEqual([1, 2])
    expect(result.rejected).toEqual([])
    expect(result.complete).toBe(true)
  })
})

const firstUser = (req: ChatRequest) =>
  textOf(req.messages.find((m) => m.role === 'user') ?? { role: 'user' })

describe('candidates of a conversation that did not finish', () => {
  it('survive a context overflow on a later request', async () => {
    const none = planned({ final: { summary: 'Values.', walkthrough: [], candidates: [] } })
    const { result, progress } = await run(
      (req, i) => {
        if (isVerifier(req) || !whole(req)) {
          return none(req, i)
        }
        return req.messages.some((m) => m.role === 'tool')
          ? {
              status: 400,
              body: { error: { message: 'This request exceeds the maximum context length' } },
            }
          : { toolCalls: [report(0), report(1)] }
      },
      { maxOutputTokens: 4096 },
      largeRepo(),
    )
    expect(progress).toContainEqual(
      expect.stringContaining('because the provider said the request was too large'),
    )
    // The smaller groups found nothing. The two candidates still reach verification.
    expect(result.findings.map((f) => f.line).sort((a, b) => a - b)).toEqual([1, 2])
    expect(result.complete).toBe(true)
  })

  it('stay when a smaller group restates one with evidence that does not exist', async () => {
    const none = planned({ final: { summary: 'Values.', walkthrough: [], candidates: [] } })
    const broken = planned({
      final: {
        summary: 'Values.',
        walkthrough: [],
        candidates: [issue(0, { evidence: ['src/values.ts:9999 computes v0'] })],
      },
    })
    const { result } = await run(
      (req, i) => {
        if (isVerifier(req) || !whole(req)) {
          const first = firstUser(req)
          return first.includes('compute(0)') && !first.includes('Cross-part check')
            ? broken(req, i)
            : none(req, i)
        }
        return twoThenCut(req)
      },
      { maxOutputTokens: 4096 },
      largeRepo(),
    )
    // The restated candidate is set aside for its evidence. The one it restated is still valid.
    expect(result.findings.map((f) => f.line).sort((a, b) => a - b)).toEqual([1, 2])
    expect(result.rejected.map((r) => r.reason)).toEqual([
      expect.stringMatching(/^Set aside because /),
    ])
  })

  it('are verified even when no group could be reviewed afterwards', async () => {
    const verdicts = planned({})
    const { result } = await run(
      (req, i) => {
        if (isVerifier(req)) {
          return verdicts(req, i)
        }
        if (!whole(req)) {
          // Every smaller group fails at the provider.
          return { status: 500, body: { error: { message: 'upstream failed' } } }
        }
        return twoThenCut(req)
      },
      { maxOutputTokens: 4096 },
      largeRepo(),
    )
    expect(result.findings.map((f) => f.line).sort((a, b) => a - b)).toEqual([1, 2])
    expect(result.complete).toBe(false)
    expect(result.coverage?.reviewedLines).toBe(0)
    expect(result.skipped.map((s) => s.path)).toContain('src/values.ts')
    expect(result.summary).toContain('This review is incomplete.')
  })
})

describe('what counts as a defect', () => {
  it('leaves repeated or slower work to the author unless something ends up wrong', () => {
    for (const prompt of [INVESTIGATOR_SYSTEM, COMPACT_INVESTIGATOR]) {
      expect(prompt).toContain(
        'Work that is only repeated, slower or heavier than it could be is not a defect unless it breaks a contract or risks hangs, leaks or exhaustion.',
      )
    }
    expect(VERIFIER_SYSTEM).toContain(
      'The only consequence is work that is repeated, slower or heavier than it could be. Nothing ends up wrong, stuck, leaked or exhausted, and no documented limit or contract is broken.',
    )
    expect(VERIFIER_SYSTEM).toContain('If they settle the claim, return the verdict immediately.')
  })

  it('requires evidence of an external failure without dismissing accepted inputs', () => {
    expect(VERIFIER_SYSTEM).toContain(
      'Answer "insufficient" if an essential external fact is unknown.',
    )
    expect(VERIFIER_SYSTEM).toContain(
      'a failure the code itself demonstrates for an accepted input',
    )
    expect(INVESTIGATOR_SYSTEM).toContain('identify the actual call, lookup or contract that fails')
    expect(COMPACT_INVESTIGATOR).toContain(
      'Do not assume what an external dependency or environment provides',
    )
    expect(VERIFIER_SYSTEM).toContain(
      'When the changed code has callers or consumers in the repository and the failure depends on what one of them passes or does, the trigger must be reachable through at least one of them. Reject the claim when every one of them is safe.',
    )
    expect(VERIFIER_SYSTEM).toContain(
      'Answer "insufficient" instead when the decision depends on code you could not read or on output marked incomplete.',
    )
  })

  it('does not rule out a function that fails on its own for having no caller', () => {
    // A missing caller rules a claim out only when the failure is about what a caller does.
    expect(VERIFIER_SYSTEM).not.toContain(
      'When the failure needs a caller or consumer and none in the repository is affected',
    )
    expect(VERIFIER_SYSTEM).toContain(
      'Code that nothing in the repository calls, such as an entry point, is called from outside. Judge it on the inputs and state it accepts, and do not reject a claim about it for having no caller.',
    )
    // Callers that exist still decide: a caller that could pass something else is not a trigger.
    expect(VERIFIER_SYSTEM).not.toContain('Exported code and entry points are called from outside.')
    expect(VERIFIER_SYSTEM).toContain(
      'A caller that does not exist, or an input that no existing caller passes, is not a trigger.',
    )
  })
})
