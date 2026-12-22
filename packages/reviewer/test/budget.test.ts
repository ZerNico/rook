import { reporting } from '../../../evals/scripted-provider'
// Budget scheduling against a local scripted provider: investigation keeps to its share, the
// final answer and severity-ordered verification keep their reserve under tight request, tool and
// reported-token limits, and real exhaustion stays visibly incomplete.
import { afterEach, describe, expect, it } from 'vitest'
import { cases } from '../../../evals/cases'
import type { ChatRequest, Json, Script, ScriptReply } from '../../../evals/scripted-provider'
import { reviewWith, runEffect } from '../src/index'
import { defaultBudget } from '../src/policy'
import {
  CHECK,
  READ,
  beforeChecks,
  jobCeiling,
  independentCeiling,
  FINAL_OUTPUT,
  INITIAL_GROWTH,
  ROUND_OUTPUT,
  affordablePrompt,
  sizePass,
  adaptiveKeys,
  standardPass,
  hardCeiling,
  roundStop,
} from '../src/schedule'
import {
  candidate,
  makeRepo,
  planned,
  startScriptedProvider,
  statuses,
  textOf,
  wantsAssessment,
} from './helpers'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn()
  }
})

/** The replayed limits: 16 requests, 32 tool calls and a 180k reported-token stop threshold. */
const TIGHT = { maxRequests: 16, maxToolCalls: 32, maxTokens: 180_000, wallSeconds: 300 }

const regression = cases[0]

const isVerifier = (req: ChatRequest) =>
  textOf(req.messages[0] ?? { role: 'system' }).includes('independent verifier')
const userText = (req: ChatRequest) =>
  textOf(req.messages.find((m) => m.role === 'user') ?? { role: 'user' })

/**
 * Report heavy usage, as a gateway with a large fixed overhead would: every request costs its
 * serialized size plus `base` input tokens and `output` output tokens.
 */
const heavy =
  (script: Script, base = 8000, output = 400): Script =>
  async (req, i) => {
    const reply = await script(req, i)
    if (
      typeof reply === 'object' &&
      ('content' in reply || 'toolCalls' in reply || 'review' in reply)
    ) {
      return {
        ...reply,
        usage: {
          prompt_tokens: Math.ceil(JSON.stringify(req).length / 3) + base,
          completion_tokens: output,
        },
      }
    }
    return reply
  }

/** An investigator that never stops on its own: three new parallel reads every round. */
type Call = { name: string; arguments: Record<string, Json> }
const stalling = Array.from({ length: 64 }, (_, i): Array<Call> => [
  { name: 'readFile', arguments: { path: 'src/users.ts', startLine: 1 + i, endLine: 1 + i } },
  { name: 'readFile', arguments: { path: 'src/greeting.ts', startLine: 1 + i, endLine: 1 + i } },
  { name: 'searchCode', arguments: { literal: `findUser${i}` } },
])

const twoCandidates = {
  summary: 'findUser may now return null.',
  walkthrough: [{ path: 'src/users.ts', description: 'returns null on a miss' }],
  candidates: [
    candidate({ title: 'Minor follow-up', severity: 'minor', line: 8 }),
    candidate({ title: 'Caller crashes on null', severity: 'critical' }),
  ],
}

const setup = async (script: Script, spec?: Parameters<typeof makeRepo>[0]) => {
  const provider = await startScriptedProvider(script)
  const repo = makeRepo(spec ?? { base: regression.base, changes: [regression.change] })
  cleanup.push(() => provider.close(), repo.cleanup)
  const model = { baseUrl: provider.baseUrl, model: 'scripted' }
  return { provider, input: { cwd: repo.dir, base: 'main', head: 'feature', model } }
}

const reported = (r: { usage: { inputTokens: number | null; outputTokens: number | null } }) =>
  (r.usage.inputTokens ?? 0) + (r.usage.outputTokens ?? 0)

/** Usage counters with defaults. */
const at = (o: Partial<{ requests: number; toolCalls: number; tokens: number; now: number }>) => ({
  requests: 0,
  toolCalls: 0,
  tokens: 0,
  now: 0,
  ...o,
})

describe('budget schedule (pure)', () => {
  it('admits a second read after a slow primary pass without shifting any explicit ceiling', () => {
    const target = hardCeiling({ ...defaultBudget, ...standardPass }, 0)
    const hard = hardCeiling(defaultBudget, 0)
    const spent = at({ now: 588_309, requests: 23, tokens: 511_968, toolCalls: 31 })
    const costs = { round: 30_000, final: 35_000, requestMs: 25_579 }
    const stop = (limit: typeof hard) =>
      roundStop(beforeChecks(limit, 0, 1, 25_000, true), spent, costs, 0, 2)
    expect(stop(target)).toBe('tokens')
    expect(stop({ ...target, tokens: hard.tokens })).toBe('time')
    const limit = independentCeiling(target, hard, spent)
    expect(stop(limit)).toBeUndefined()
    expect(limit).toEqual({ deadline: 888_309, requests: 60, toolCalls: 80, tokens: 811_968 })
    expect(independentCeiling(target, target, spent)).toEqual(target)
    expect(independentCeiling(target, hard, at({}))).toEqual(target)
    expect(
      independentCeiling(
        target,
        hard,
        at({ now: 3_550_000, requests: 238, toolCalls: 390, tokens: 3_990_000 }),
      ),
    ).toEqual(hard)
  })

  it('leaves room for checks without locking a tiny review out of its first read', () => {
    const hard = hardCeiling({ ...defaultBudget, ...TIGHT }, 0)
    expect(beforeChecks(hard, 0, 2, 20_000)).toEqual({
      requests: 12,
      toolCalls: 26,
      tokens: 157_500,
      deadline: 200_000,
    })
    expect(beforeChecks(hard, 0, 0, 20_000)).toEqual(hard)
    for (const requests of [2, 3]) {
      expect(beforeChecks({ ...hard, requests }, 0, 5, 20_000).requests).toBe(2)
    }
  })

  it('sizes an initial prompt so one tool round and its answer fit the given tokens', () => {
    const extra = { toolTokens: 1500, finalTokens: 600, maxOutputTokens: 4096 }
    const cost = (p: number, cal: number) =>
      cal * (2 * p + extra.toolTokens + INITIAL_GROWTH + extra.finalTokens) +
      ROUND_OUTPUT +
      FINAL_OUTPUT +
      128
    for (const tokens of [10_000, 130_000, 390_000]) {
      for (const cal of [1, 1.5, 4]) {
        const p = affordablePrompt(tokens, cal, extra)
        // Zero means not even an empty prompt is affordable.
        expect(p === 0 || cost(p, cal) <= tokens).toBe(true)
        expect(cost(p + 2, cal)).toBeGreaterThan(tokens)
      }
    }
    // Even a wide window is bounded by the cost of the answer and first read.
    expect(affordablePrompt(390_000 / 3, 1, extra)).toBeLessThan(65_000)
    expect(affordablePrompt(1000, 1, extra)).toBe(0)
    expect(affordablePrompt(Infinity, 1, extra)).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('stops a round when it would leave no room for the answer', () => {
    const ceiling = { requests: 10, toolCalls: 20, tokens: 100_000, deadline: 60_000 }
    const costs = { round: 10_000, final: 12_000, requestMs: 1000 }
    expect(roundStop(ceiling, at({}), costs, 0, 16)).toBeUndefined()
    expect(roundStop(ceiling, at({ requests: 9 }), costs, 0, 16)).toBe('requests')
    expect(roundStop(ceiling, at({ toolCalls: 20 }), costs, 0, 16)).toBe('tools')
    expect(roundStop(ceiling, at({ tokens: 79_000 }), costs, 0, 16)).toBe('tokens')
    expect(roundStop(ceiling, at({ now: 58_500 }), costs, 0, 16)).toBe('time')
    expect(roundStop(ceiling, at({}), costs, 16, 16)).toBe('turns')
  })

  it('keeps one assessment for every remaining group when there is no room for tools', () => {
    const pool = { requests: 5, toolCalls: 20, tokens: 100_000, deadline: 60_000 }
    expect(jobCeiling(pool, at({}), READ, 4, 5000, 10).requests).toBe(2)
    expect(jobCeiling(pool, at({ requests: 2 }), READ, 3, 50_000, 10).requests).toBe(3)
  })

  it('shares what is left fairly, with a minimum of requests per item', () => {
    const pool = { requests: 10, toolCalls: 20, tokens: 100_000, deadline: 1000 }
    const u = { requests: 2, toolCalls: 4, tokens: 20_000, now: 200 }
    expect(jobCeiling(pool, u, READ, 4, 5000, 10)).toEqual({
      requests: 4,
      toolCalls: 8,
      tokens: 40_000,
      deadline: 400,
    })
    expect(jobCeiling(pool, { ...u, requests: 9 }, READ, 4, 5000, 10).requests).toBe(10)
  })
})

/** Investigator and verifier that answer directly with valid JSON and never call tools. */
const direct: Script = (req) => {
  if (isVerifier(req)) {
    return {
      content: JSON.stringify({
        verdict: 'confirmed',
        reason: 'Caller dereferences.',
        evidence: ['src/greeting.ts:4 dereferences'],
      }),
    }
  }
  return { review: { ...twoCandidates, candidates: [candidate()] } }
}

describe('budget scheduling (scripted provider)', () => {
  it('admits a single reporting request without budgeting a tool round too', async () => {
    const { input, provider } = await setup(planned({}), {
      base: { 'x.ts': 'old\n' },
      changes: [{ 'x.ts': 'new\n' }],
    })
    const result = await runEffect(
      reviewWith(input, { budget: { maxRequests: 1, maxTokens: 5000 } }),
    )
    expect(provider.requests).toHaveLength(1)
    expect(reporting(provider.requests[0])).toBe(true)
    expect(result.complete).toBe(true)
  })

  it('keeps both failure triggers even if the same explanation covers both', async () => {
    const a = candidate({ trigger: 'The account expired.' })
    const b = { ...a, trigger: 'The account was suspended.' }
    const plan = planned({ final: { ...twoCandidates, candidates: [a, b] } })
    const { input } = await setup((req, i) =>
      isVerifier(req) && req.response_format
        ? {
            content: JSON.stringify({
              verdict: 'confirmed',
              reason: `${a.trigger} ${b.trigger} ${a.consequence}`,
              evidence: [],
            }),
          }
        : plan(req, i),
    )
    expect((await runEffect(reviewWith(input))).findings).toHaveLength(2)
  })

  it('reports the same corrected failure once even when the proposals differed', async () => {
    const { input } = await setup(
      planned({
        final: {
          ...twoCandidates,
          candidates: [candidate(), candidate({ trigger: 'Expired account.' })],
        },
        corrected: {
          trigger: 'A new user is missing.',
          explanation: 'Lookup returns null.',
          suggestionFits: false,
        },
      }),
    )
    const result = await runEffect(reviewWith(input))
    expect(result.findings).toHaveLength(1)
    expect(result.findings[0].triggerCorrected).toBe(true)
  })

  it('uses a lone request for explicit dispositions, not a summary or an invented clean result', async () => {
    const checked = await setup(planned({}))
    const complete = await runEffect(reviewWith(checked.input, { budget: { maxRequests: 1 } }))
    expect(checked.provider.requests).toHaveLength(1)
    expect(reporting(checked.provider.requests[0])).toBe(true)
    expect(complete.complete).toBe(true)
    expect(complete.coverage?.reviewedLines).toBeGreaterThan(0)
    const open = await setup(planned({ final: { ...twoCandidates, candidates: [], files: [] } }))
    const unfinished = await runEffect(reviewWith(open.input, { budget: { maxRequests: 1 } }))
    expect(open.provider.requests).toHaveLength(1)
    expect(unfinished.complete).toBe(false)
    expect(unfinished.coverage?.reviewedLines).toBe(0)
  })

  it.each([[1, 2], [1], []].map((checked) => ({ checked })))(
    'uses the last answer at a token stop to credit only checked entries $checked',
    async ({ checked }) => {
      const turns = Array.from({ length: 32 }, (_, i) => [
        { name: 'readFile', arguments: { path: 'context.ts', startLine: i + 1, endLine: i + 5 } },
      ])
      const { input, provider } = await setup(
        heavy(
          planned({
            turns,
            final: {
              summary: 'Reviewed the change.',
              walkthrough: [],
              candidates: [],
              ...statuses(2, checked),
            },
          }),
          2000,
          1200,
        ),
        {
          base: { 'context.ts': 'export const value = 42\n'.repeat(50) },
          changes: [{ 'a.ts': 'export const a = 1\n', 'b.ts': 'export const b = 2\n' }],
        },
      )
      const result = await runEffect(reviewWith(input, { budget: { maxTokens: 90_000 } }))
      const answers = provider.requests.filter(reporting)
      expect(answers).toHaveLength(1)
      expect(wantsAssessment(answers[0])).toBe(true)
      expect(result.coverage?.reviewedLines).toBe(checked.length)
      expect(result.complete).toBe(checked.length === 2)
      expect(reported(result)).toBeLessThanOrEqual(90_000)
      if (!result.complete) {
        expect(result.diagnostics?.stops).toContainEqual({ stage: 'investigation', code: 'tokens' })
      }
    },
  )

  it('fits the assessment after parallel reads grow past the token estimate', async () => {
    const reads = Array.from({ length: 8 }, (_, i) => ({
      name: 'readFile',
      arguments: { path: 'context.ts', startLine: i * 200 + 1, endLine: (i + 1) * 200 },
    }))
    const { input, provider } = await setup(heavy(planned({ turns: [reads] }), 0), {
      base: { 'context.ts': `// ${'x'.repeat(100)}\n`.repeat(1600) },
      changes: [{ 'a.ts': 'export const a = 1\n' }],
    })
    const result = await runEffect(
      reviewWith(
        { ...input, model: { ...input.model, contextWindowTokens: 128_000 } },
        { budget: { maxTokens: 40_000 } },
      ),
    )
    expect(provider.requests).toHaveLength(2)
    expect(wantsAssessment(provider.requests[1])).toBe(true)
    expect(provider.requests[1].messages.map(textOf).join('\n')).toContain('output omitted')
    expect(result.complete).toBe(true)
    expect(reported(result)).toBeLessThanOrEqual(40_000)
  })

  it('keeps explicit default limits independent with a full primary answer', async () => {
    const candidates = Array.from({ length: 21 }, (_, i) =>
      candidate({
        line: i + 1,
        path: 'values.ts',
        title: `Bad value ${i}`,
        evidence: [`values.ts:${i + 1}`],
      }),
    )
    const { input, provider } = await setup(planned({ final: { ...twoCandidates, candidates } }), {
      base: { 'README.md': 'start\n' },
      changes: [{ 'values.ts': candidates.map((_, i) => `const value${i} = 0`).join('\n') + '\n' }],
    })
    const result = await runEffect(
      reviewWith(input, { budget: { maxVerifications: 20, maxFindings: 15, investigators: 2 } }),
    )
    expect(provider.requests.filter((r) => isVerifier(r) && r.response_format)).toHaveLength(20)
    expect(result.diagnostics?.stages.synthesis.requests).toBe(0)
    expect(result.findings).toHaveLength(15)
    expect(result.rejected.filter((r) => r.reason.includes('finding limit'))).toHaveLength(5)
    expect(result.coverage?.unverified).toBe(1)
    expect(result.complete).toBe(false)
  })

  it('reserves the assessment even when a high-output gateway omits usage', async () => {
    const { input, provider } = await setup(
      planned({
        turns: [[{ name: 'readFile', arguments: { path: 'src/users.ts' } }]],
        usage: null,
      }),
    )
    const model = {
      ...input.model,
      detectedLimits: { contextWindowTokens: 200_000, maxOutputTokens: 65_536 },
    }
    const result = await runEffect(
      reviewWith({ ...input, model }, { budget: { maxTokens: 50_000 } }),
    )
    expect(provider.requests[0].messages.map(textOf).join(' ')).toContain('src/users.ts')
    expect(provider.requests.some(reporting)).toBe(true)
    expect(result.complete).toBe(true)
    expect(result.usage.inputTokens).toBeNull()
  })

  it.each([8, 10])(
    'keeps independently confirmed losses of two different records on line %i',
    async (line) => {
      const account = candidate({
        title: 'Wrong account record deleted',
        trigger: 'The caller submits `id=0`.',
        consequence: 'The system deletes the account record instead of the selected record.',
        evidence: ['src/users.ts:8', 'src/users.ts:10'],
      })
      const audit = {
        ...account,
        line,
        title: 'Wrong audit record deleted',
        consequence: account.consequence.replace('account', 'audit'),
      }
      const { input } = await setup(
        planned({ final: { ...twoCandidates, candidates: [account, audit] } }),
      )
      const result = await runEffect(reviewWith(input))
      expect(result.findings.map((f) => f.title)).toEqual([account.title, audit.title])
    },
  )

  it('keeps independently verified scenarios when only wording suggests a match', async () => {
    const issue = candidate({
      title: '`mode != "test"` guard is treated as inert',
      trigger:
        'A module has `if mode != "test":` with definitions inside, and a line in that block changes.',
      consequence:
        'The block counts as inert, so the change selects no tests even though the body runs on import.',
    })
    const restated = {
      ...issue,
      title: '`if mode != "test":` block is treated as inert',
      trigger:
        'A module has `if mode != "test":` with code in it, and a change touches that block.',
      consequence: 'The block runs on every import, but the change selects no tests.',
    }
    const differentCondition = { ...issue, trigger: issue.trigger.replace('!=', '==') }
    const differentImpact = {
      ...issue,
      consequence:
        'The block counts as inert, so the change selects all tests even though the body runs on import.',
    }
    const plan = planned({
      final: {
        ...twoCandidates,
        candidates: [issue, restated, differentCondition, differentImpact],
      },
    })
    const { input, provider } = await setup((req, i) =>
      isVerifier(req) && req.response_format
        ? {
            content: JSON.stringify({
              verdict: 'confirmed',
              reason: `${issue.trigger} ${issue.consequence}`,
              evidence: [],
            }),
          }
        : plan(req, i),
    )
    const result = await runEffect(reviewWith(input))
    expect(provider.requests.filter((r) => isVerifier(r) && r.response_format)).toHaveLength(4)
    expect(result.findings.map((f) => f.failureScenario)).toEqual(
      [issue, restated, differentCondition, differentImpact].map(
        (c) => `${c.trigger} ${c.consequence}`,
      ),
    )
    expect(result.rejected).toEqual([])
  })

  it('does not buy an optional read that leaves no room for a follow up check', async () => {
    const { input, provider } = await setup(planned({}))
    const result = await runEffect(
      reviewWith(input, { budget: { investigators: 2, maxRequests: 5 } }),
    )
    expect(result.complete).toBe(true)
    expect(provider.requests).toHaveLength(2)
    expect(result.diagnostics?.stages.synthesis.requests).toBe(0)
  })

  it('uses the last request for the most severe claim, not the last one in line', async () => {
    const { provider, input } = await setup(planned({ final: twoCandidates }))
    const result = await runEffect(reviewWith(input, { budget: { maxRequests: 3 } }))
    expect(provider.requests.filter(isVerifier)).toHaveLength(1)
    expect(result.findings.map((f) => f.severity)).toEqual(['critical'])
    expect(result.coverage?.unverified).toBe(1)
    expect(result.complete).toBe(false)
  })

  it('spends an odd request on the critical check before the minor one', async () => {
    const { provider, input } = await setup(planned({ final: twoCandidates }))
    const result = await runEffect(reviewWith(input, { budget: { maxRequests: 5 } }))
    const checks = provider.requests.filter(isVerifier)
    expect(checks).toHaveLength(3)
    expect(userText(checks[0])).toContain('Caller crashes on null')
    expect(checks[0].tools?.length).toBeGreaterThan(0)
    expect(userText(checks[2])).toContain('Minor follow-up')
    expect(checks[2].tools ?? []).toEqual([])
    expect(result.complete).toBe(true)
  })

  it.each(['direct', 'structured'] as const)(
    'keeps an inconclusive %s verdict pending when a context retry removed evidence',
    async (mode) => {
      const plan = planned({ final: { ...twoCandidates, candidates: [candidate()] } })
      const { input, provider } = await setup(
        (req, i) => {
          if (!isVerifier(req)) {
            return plan(req, i)
          }
          const output = req.messages
            .filter((m) => m.role === 'tool')
            .map(textOf)
            .join('\n')
          if (!output) {
            return { toolCalls: [{ name: 'readFile', arguments: { path: 'caller.ts' } }] }
          }
          if (mode === 'structured' && !req.response_format) {
            return { content: 'checked' }
          }
          if (output.includes('callerEvidence')) {
            return {
              status: 400,
              body: {
                error: {
                  code: 'context_length_exceeded',
                  message: 'Maximum context length exceeded',
                },
              },
            }
          }
          return {
            content: JSON.stringify({
              verdict: 'insufficient',
              reason: 'Caller evidence is missing.',
              evidence: [],
            }),
          }
        },
        {
          base: { ...regression.base, 'caller.ts': 'const callerEvidence = true\n'.repeat(50) },
          changes: [regression.change],
        },
      )
      const result = await runEffect(reviewWith(input))
      expect(provider.requests.filter(isVerifier).at(-1)?.messages.map(textOf).join(' ')).toContain(
        'output omitted',
      )
      expect(result.coverage?.reviewedLines).toBe(result.coverage?.changedLines)
      expect(result.coverage?.unverified).toBe(1)
      expect(result.complete).toBe(false)
      expect(result.diagnostics?.stops).toContainEqual({
        stage: 'verification',
        code: 'context-unavailable',
      })
    },
  )

  it('sets aside a fully examined but inconclusive claim without demanding another pass', async () => {
    const plan = planned({ final: { ...twoCandidates, candidates: [candidate()] } })
    const { input } = await setup((req, i) =>
      isVerifier(req) && req.response_format
        ? {
            content: JSON.stringify({
              verdict: 'insufficient',
              reason: 'The public contract is ambiguous.',
              evidence: [],
            }),
          }
        : plan(req, i),
    )
    const result = await runEffect(reviewWith(input))
    expect(result.complete).toBe(true)
    expect(result.coverage?.unverified).toBeUndefined()
    expect(result.findings).toEqual([])
    expect(result.rejected[0]?.reason).toMatch(/^Not confirmed/)
  })

  it.each([1, 2])(
    'gives only the enabled independent read room after the primary estimate is spent (%i)',
    async (investigators) => {
      const ordinary = planned({})
      const late = planned({ final: { ...twoCandidates, candidates: [candidate()] } })
      const { provider, input } = await setup(async (req, i) => {
        const independent = userText(req).includes('## Independent check')
        const reply = await (independent ? late : ordinary)(req, i)
        if (typeof reply !== 'object' || !('review' in reply) || independent) {
          return reply
        }
        // A mandatory review can legitimately finish beyond its adaptive estimate.
        return { ...reply, usage: { prompt_tokens: 610_000, completion_tokens: 400 } }
      })
      const result = await runEffect(reviewWith(input, { budget: { investigators } }))
      expect(result.complete).toBe(true)
      expect(result.findings).toHaveLength(investigators - 1)
      const extras = provider.requests.filter((r) => userText(r).includes('## Independent check'))
      expect(extras).toHaveLength(investigators === 2 ? 2 : 0)
      if (investigators === 2) {
        expect(userText(extras[0])).toContain('state transitions')
        expect(userText(extras[0])).toContain('ownership')
        expect(userText(extras[0])).not.toContain('NARRATIVE_ONLY')
        expect(provider.requests.filter(isVerifier)).toHaveLength(2)
      }
    },
  )

  it('never extends a fixed pass to pay for an independent read', async () => {
    const ordinary = planned({})
    const { provider, input } = await setup(async (req, i) => {
      const reply = await ordinary(req, i)
      return typeof reply === 'object' && 'review' in reply
        ? { ...reply, usage: { prompt_tokens: 595_000, completion_tokens: 200 } }
        : reply
    })
    const result = await runEffect(
      reviewWith(input, { budget: { investigators: 2, maxTokens: 600_000 } }),
    )
    expect(result.complete).toBe(true)
    expect(provider.requests).toHaveLength(2)
  })

  it('shares one extra allowance across all groups instead of resetting it after every read', async () => {
    const source = Array.from({ length: 380 }, (_, i) => `export const n${i}=compute(${i})\n`).join(
      '',
    )
    const { input, provider } = await setup(
      (req) => {
        const prompt = userText(req)
        const independent = prompt.includes('## Independent check')
        const used = independent ? 285_000 : 305_000
        return {
          review: { summary: 'Done', walkthrough: [], candidates: [] },
          usage: { prompt_tokens: used, completion_tokens: 10 },
        }
      },
      {
        base: { 'README.md': 'start\n' },
        changes: [
          { 'src/work.ts': source, 'docs/notes.md': 'Updated docs and examples.\n'.repeat(540) },
        ],
      },
    )
    const r = await runEffect(
      reviewWith(
        { ...input, model: { ...input.model, contextWindowTokens: 24_000 } },
        { budget: { investigators: 2 } },
      ),
    )
    expect(r.complete).toBe(true)
    expect(r.coverage?.groupsCompleted).toBe(2)
    expect(
      provider.requests.filter((req) => userText(req).includes('## Independent check')),
    ).toHaveLength(1)
    expect(provider.requests.some((req) => userText(req).includes('## Cross-part check'))).toBe(
      false,
    )
    expect(reported(r)).toBeLessThan(910_000)
  })

  it('only spends spare capacity on a second independent read and keeps its unique claim', async () => {
    const one = planned({ final: { ...twoCandidates, candidates: [twoCandidates.candidates[0]] } })
    const two = planned({ final: twoCandidates })
    let answered = 0
    const { input, provider } = await setup((req, i) => {
      const plan = answered === 0 ? one : two
      if (!isVerifier(req) && reporting(req)) {
        answered++
      }
      return plan(req, i)
    })
    const result = await runEffect(reviewWith(input, { budget: { investigators: 2 } }))
    expect(answered).toBe(2)
    expect(result.complete).toBe(true)
    expect(result.findings.map((f) => f.severity)).toEqual(['critical', 'minor'])
    expect(provider.requests.filter((r) => isVerifier(r) && r.response_format)).toHaveLength(2)
    const starts = provider.requests.filter((r) => !isVerifier(r) && !reporting(r))
    expect(starts).toHaveLength(2)
    expect(userText(starts[1])).not.toContain('Minor follow-up')
  })

  it('does not check or post a confirmed issue again when the second look words it differently', async () => {
    const [minor, major] = twoCandidates.candidates
    const reworded = {
      ...major,
      title: 'Same failure in other words',
      trigger: 'Another description of the trigger.',
      consequence: 'Another description of the result.',
    }
    const first = planned({ final: { ...twoCandidates, candidates: [major] } })
    const second = planned({
      final: { ...twoCandidates, candidates: [reworded, minor] },
    })
    const { input, provider } = await setup((req, i) =>
      (userText(req).includes('## Independent check') ? second : first)(req, i),
    )
    const result = await runEffect(reviewWith(input, { budget: { investigators: 2 } }))
    expect(result.complete).toBe(true)
    expect(result.findings.map((f) => f.title)).toEqual([major.title, minor.title])
    expect(provider.requests.filter((r) => isVerifier(r) && r.response_format)).toHaveLength(2)
  })

  it.each([false, true])(
    'only uses spare hard budget for one excerpt verdict per extra claim (fixed: %s)',
    async (fixed) => {
      const ordinary = planned({})
      const late = planned({ final: twoCandidates })
      const { input, provider } = await setup(async (req, i) => {
        if (!userText(req).includes('## Independent check')) {
          return ordinary(req, i)
        }
        const reply = await late(req, i)
        return typeof reply === 'object' && 'review' in reply
          ? { ...reply, usage: { prompt_tokens: 599_500, completion_tokens: 120 } }
          : reply
      })
      const result = await runEffect(
        reviewWith(input, {
          budget: { investigators: 2, ...(fixed ? { maxTokens: 600_000 } : null) },
        }),
      )
      expect(provider.requests.filter(isVerifier)).toHaveLength(fixed ? 0 : 2)
      expect(result.complete).toBe(!fixed)
      expect(result.findings).toHaveLength(fixed ? 0 : 2)
      expect(result.coverage?.unverified).toBe(fixed ? 2 : undefined)
    },
  )

  it.each(['none', 'repeat', 'bad-anchor', 'bad-evidence'])(
    'uses the last optional check on source with cross-group report: %s',
    async (extra) => {
      const source = Array.from(
        { length: 380 },
        (_, i) => `export const n${i}=compute(${i})\n`,
      ).join('')
      const first = candidate({
        title: 'Primary claim',
        path: 'src/work.ts',
        line: 1,
        evidence: ['src/work.ts:1'],
      })
      const second = candidate({
        title: 'Late retry overwrites newer state',
        path: 'src/work.ts',
        line: 2,
        evidence: ['src/work.ts:2'],
      })
      const verify = planned({})
      const reads: Array<string> = []
      const { input, provider } = await setup(
        (req, i) => {
          if (isVerifier(req)) {
            return verify(req, i)
          }
          const prompt = userText(req)
          const cross = prompt.includes('## Cross-part check')
          const code = prompt.includes('compute(0)')
          if (!cross) {
            reads.push(prompt)
          }
          const crossClaims =
            extra === 'none'
              ? []
              : [
                  extra === 'repeat'
                    ? first
                    : extra === 'bad-evidence'
                      ? { ...second, evidence: ['src/work.ts:999'] }
                      : { ...first, line: 999 },
                ]
          const claims = cross ? crossClaims : code ? [reads.length <= 2 ? first : second] : []
          return { review: { summary: 'Checked.', walkthrough: [], candidates: claims } }
        },
        {
          base: { 'README.md': 'start\n' },
          changes: [
            { 'src/work.ts': source, 'docs/notes.md': 'Updated docs and examples.\n'.repeat(540) },
          ],
        },
      )
      const result = await runEffect(
        reviewWith(
          { ...input, model: { ...input.model, contextWindowTokens: 24_000 } },
          { budget: { investigators: 2, maxVerifications: 2 } },
        ),
      )
      expect(reads).toHaveLength(3)
      expect(reads[2]).toContain('compute(0)')
      expect(reads[2]).not.toContain('Primary claim')
      expect(reads[2]).toContain('work backwards')
      expect(result.findings.map((f) => f.line)).toEqual([1, 2])
      expect(provider.requests.filter(isVerifier)).toHaveLength(4)
      expect(result.complete).toBe(true)
    },
  )

  it('never trades required verification for a second read or expands fixed limits', async () => {
    const { provider, input } = await setup(planned({ final: twoCandidates }))
    const result = await runEffect(
      reviewWith(input, { budget: { investigators: 2, maxRequests: 4, maxFindings: 1 } }),
    )
    expect(provider.requests).toHaveLength(4)
    expect(provider.requests.filter(isVerifier)).toHaveLength(2)
    expect(result.complete).toBe(true)
    expect(result.findings.map((f) => f.severity)).toEqual(['critical'])
    expect(result.rejected[0]?.reason).toContain('finding limit')
  })

  it('does not make the review incomplete if a spare second read fails', async () => {
    const first = planned({ final: { ...twoCandidates, candidates: [candidate()] } })
    let completed = false
    const { input, provider } = await setup((req, i) => {
      if (completed && !isVerifier(req)) {
        return { status: 400, body: { error: { message: 'unavailable' } } }
      }
      if (!isVerifier(req) && reporting(req)) {
        completed = true
      }
      return first(req, i)
    })
    const result = await runEffect(reviewWith(input, { budget: { investigators: 2 } }))
    expect(result.complete).toBe(true)
    expect(result.findings).toHaveLength(1)
    expect(result.diagnostics?.stages.synthesis.requests).toBe(1)
    expect(isVerifier(provider.requests.at(-2)!)).toBe(true)
    expect(result.diagnostics?.stops).toContainEqual({ stage: 'synthesis', code: 'provider' })
  })

  it.each([
    { name: 'searchCode', arguments: { literal: 'commonCaller' } },
    { name: 'findFiles', arguments: { glob: 'calls/*.ts' } },
    { name: 'readFile', arguments: { path: 'long.ts', endLine: 500 } },
    { name: 'readFile', arguments: { path: 'long.ts' } },
    { name: 'readFile', arguments: { path: 'long.ts', startLine: 501 } },
    { name: 'getDiff', arguments: { path: 'long.ts' } },
    { name: 'getDiff', arguments: { path: 'src/users.ts', fromRow: 999 } },
  ] as Array<Call>)(
    'keeps insufficient verdicts pending after a truncated $name result',
    async (call) => {
      const plan = planned({
        final: { ...twoCandidates, candidates: [candidate()] },
        verifierTurns: [[call]],
      })
      const { input, provider } = await setup(
        (req, i) =>
          isVerifier(req) && req.response_format
            ? {
                content: JSON.stringify({
                  verdict: 'insufficient',
                  reason: 'Missing source.',
                  evidence: [],
                }),
              }
            : plan(req, i),
        {
          base: {
            ...regression.base,
            'long.ts': 'commonCaller()\n'.repeat(500),
            ...Object.fromEntries(
              Array.from({ length: 201 }, (_, i) => [`calls/${i}.ts`, 'test\n']),
            ),
          },
          changes: [regression.change],
        },
      )
      const result = await runEffect(reviewWith(input))
      expect(provider.requests.filter(isVerifier).at(-1)?.messages.map(textOf).join(' ')).toMatch(
        /incomplete:|not shown|after the end|past the end|not part of this change/,
      )
      expect(result.coverage?.unverified).toBe(1)
      expect(result.complete).toBe(false)
    },
  )

  it('never counts a failed evidence read as a completed check', async () => {
    const plan = planned({
      final: { ...twoCandidates, candidates: [candidate()] },
      verifierTurns: [[{ name: 'readFile', arguments: { path: 'no-such-file.ts' } }]],
    })
    const { input } = await setup((req, i) =>
      isVerifier(req) && req.response_format
        ? {
            content: JSON.stringify({
              verdict: 'insufficient',
              reason: 'Missing dependency',
              evidence: [],
            }),
          }
        : plan(req, i),
    )
    const result = await runEffect(reviewWith(input))
    expect(result.complete).toBe(false)
    expect(result.coverage?.unverified).toBe(1)
  })

  it('finalizes and verifies in severity order within 16 requests, 32 tools and 180k tokens', async () => {
    const { provider, input } = await setup(
      heavy(
        planned({
          turns: stalling,
          final: { ...twoCandidates, ...statuses(1, []) },
          verifierTurns: [[{ name: 'readFile', arguments: { path: 'src/greeting.ts' } }]],
          verdict: 'confirmed',
        }),
      ),
    )
    const result = await runEffect(reviewWith(input, { budget: TIGHT }))
    expect(provider.requests.length).toBeLessThanOrEqual(16)
    expect(result.usage.toolCalls).toBeLessThanOrEqual(32)
    expect(reported(result)).toBeLessThanOrEqual(180_000)
    // The investigation was cut short and says so, but its answer was still collected once.
    expect(result.complete).toBe(false)
    expect(result.summary).toMatch(/This review is incomplete\. The review stopped early/)
    const finals = provider.requests.filter((r) => !isVerifier(r) && reporting(r))
    expect(finals).toHaveLength(1)
    expect(userText(finals[0])).toContain('## Budget (trusted, from Rook)')
    // The most severe candidate was verified first, independently, and both were verified.
    const verifiers = provider.requests.filter(isVerifier)
    expect(verifiers.length).toBeGreaterThan(0)
    expect(userText(verifiers[0])).toContain('Caller crashes on null')
    expect(result.findings.map((f) => f.severity)).toEqual(['critical', 'minor'])
    const d = result.diagnostics!
    expect(d.stages.verification.requests).toBeGreaterThanOrEqual(2)
    expect(d.stops.filter((s) => s.stage === 'verification')).toEqual([])
    expect(
      d.stops.some(
        (s) => s.stage === 'investigation' && ['requests', 'tokens', 'tools'].includes(s.code),
      ),
    ).toBe(true)
    // Investigation stayed within its share of requests, including its answer.
    expect(d.stages.investigation.requests).toBeLessThanOrEqual(10)
  })

  it('keeps a verification reserve across parts and does not let synthesis spend it', async () => {
    const MARKER = 'BUG_MARKER'
    const module = (i: number) =>
      Array.from({ length: 30 }, (_, j) =>
        i === 5 && j === 20
          ? `export const value_${i}_${j} = ${MARKER}`
          : `export const value_${i}_${j} = ${j} // filler text`,
      ).join('\n') + '\n'
    const files = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`src/mod${i}.ts`, module(i)]),
    )
    let rounds = 0
    const script: Script = (req): ScriptReply => {
      if (isVerifier(req)) {
        return req.response_format
          ? { content: JSON.stringify({ verdict: 'confirmed', reason: 'seen', evidence: [] }) }
          : { content: 'checked' }
      }
      if (!reporting(req)) {
        // Stall with fresh parallel reads every round.
        rounds++
        return {
          toolCalls: [
            { name: 'readFile', arguments: { path: 'src/mod0.ts', startLine: rounds } },
            { name: 'searchCode', arguments: { literal: `value_${rounds}_` } },
          ],
        }
      }
      const text = userText(req)
      const marker = /^\s*(\d+) \+ .*BUG_MARKER/m.exec(text)
      return {
        review: {
          summary: 'Part summary.',
          ...statuses([...text.matchAll(/^### File \d+: /gm)].length, []),
          walkthrough: [],
          candidates:
            marker && text.includes('src/mod5.ts')
              ? [
                  candidate({
                    path: 'src/mod5.ts',
                    line: Number(marker[1]),
                    title: 'Marker breaks callers',
                    evidence: [`src/mod5.ts:${marker[1]} adds the marker`],
                  }),
                ]
              : [],
        },
      }
    }
    const { provider, input } = await setup(heavy(script, 6000), {
      base: { 'README.md': 'x\n' },
      changes: [files],
    })
    const result = await runEffect(
      reviewWith(
        { ...input, model: { ...input.model, contextWindowTokens: 8192, maxOutputTokens: 1024 } },
        { budget: TIGHT },
      ),
    )
    expect(provider.requests.length).toBeLessThanOrEqual(16)
    expect(result.usage.toolCalls).toBeLessThanOrEqual(32)
    expect(reported(result)).toBeLessThanOrEqual(180_000)
    const coverage = result.coverage!
    expect(coverage.groupsPlanned).toBeGreaterThan(1)
    expect(result.complete).toBe(false)
    // Every part answered at least once. A part that kept finding new code may answer again
    // after rounds past its plan. All were cut short by the stalling model and say so.
    const partFinals = provider.requests.filter(
      (r) => !isVerifier(r) && reporting(r) && !userText(r).includes('## Cross-part check'),
    )
    expect(partFinals.length).toBeGreaterThanOrEqual(coverage.groupsPlanned)
    expect(result.skipped.length).toBe(12)
    for (const s of result.skipped) {
      expect(s.reason).toMatch(
        /^not reviewed: (?:stopped early because the (request|token) budget ran out|more context was needed and .+)$/,
      )
    }
    // The candidate is still worth checking, but no part finished, so synthesizing
    // their partial answers would waste requests that can go to verification.
    expect(result.diagnostics?.stages.synthesis.requests).toBe(0)
    expect(provider.requests.some((r) => userText(r).includes('## Cross-part check'))).toBe(false)
    expect(result.findings.map((f) => f.path)).toEqual(['src/mod5.ts'])
    const d = result.diagnostics!
    expect(d.stages.verification.requests).toBeGreaterThanOrEqual(1)
    // Leave room for two independent reads and verdicts even when groups stall.
    expect(d.stages.investigation.requests).toBeLessThanOrEqual(12)
    expect(d.stops.every((s) => s.stage === 'investigation')).toBe(true)
  })

  it('takes a report and finish in the first tool round with no acknowledgement request', async () => {
    const { provider, input } = await setup(direct)
    const result = await runEffect(reviewWith(input, { budget: TIGHT }))
    expect(provider.requests).toHaveLength(2)
    expect(provider.requests.every((r) => !r.response_format)).toBe(true)
    expect(result.complete).toBe(true)
    expect(result.findings).toHaveLength(1)
    expect(result.diagnostics?.stops).toEqual([])
  })

  it('seeds the verifier with exact excerpts, not the investigator narrative', async () => {
    const { provider, input } = await setup(
      planned({
        final: { ...twoCandidates, summary: 'NARRATIVE_ONLY', candidates: [candidate()] },
      }),
    )
    await runEffect(reviewWith(input, { budget: TIGHT }))
    const verifier = provider.requests.find(isVerifier)!
    const text = userText(verifier)
    expect(text).toContain('## Source excerpts (exact')
    expect(text).toMatch(/### src\/greeting\.ts @ head, lines \d+-\d+ of \d+/)
    expect(text).toMatch(/### src\/users\.ts @ head, lines \d+-\d+ of \d+/)
    expect(text).not.toContain('NARRATIVE_ONLY')
  })

  it('asks for an excerpt-only verdict when only one request is left, and keeps "insufficient" unverified', async () => {
    const turns = stalling
    const verdicts: Array<string> = []
    const { provider, input } = await setup(
      planned({
        turns,
        final: { ...twoCandidates, candidates: [candidate()], ...statuses(1, []) },
        verdict: (req) => {
          verdicts.push(textOf(req.messages.at(-1)!))
          return 'confirmed'
        },
      }),
    )
    const ok = await runEffect(reviewWith(input, { budget: { maxRequests: 3 } }))
    const verifier = provider.requests.filter(isVerifier)
    expect(verifier).toHaveLength(1)
    expect(verifier[0].tools ?? []).toEqual([])
    expect(verdicts[0]).toMatch(/No tool rounds are available/)
    expect(ok.findings).toHaveLength(1)
    expect(ok.complete).toBe(false)

    const unsure = await setup(
      heavy(
        (req) =>
          isVerifier(req)
            ? {
                content: JSON.stringify({
                  verdict: 'insufficient',
                  reason: 'callers not shown',
                  evidence: [],
                }),
              }
            : planned({ turns, final: { ...twoCandidates, candidates: [candidate()] } })(req, 0),
        0,
        10,
      ),
    )
    const result = await runEffect(reviewWith(unsure.input, { budget: { maxRequests: 3 } }))
    expect(result.findings).toEqual([])
    expect(result.complete).toBe(false)
    expect(result.rejected).toEqual([
      {
        title: 'findUser can return null',
        reason: expect.stringMatching(
          /^Not verified because the available evidence was not enough to decide/,
        ),
      },
    ])
    expect(result.diagnostics?.stops).toContainEqual({
      stage: 'verification',
      code: 'budget-reserve',
    })
  })

  it('still asks a verifier that ran out of rounds for a verdict from what it read', async () => {
    const { provider, input } = await setup(
      planned({
        final: { ...twoCandidates, candidates: [candidate()] },
        verifierTurns: Array.from({ length: 10 }, (_, i) => [
          { name: 'readFile', arguments: { path: 'src/greeting.ts', startLine: i + 1 } },
        ]),
        verdict: 'confirmed',
      }),
    )
    const result = await runEffect(reviewWith(input, { maxVerificationTurns: 2 }))
    expect(result.findings).toHaveLength(1)
    const ask = provider.requests.find((r) => isVerifier(r) && r.response_format)!
    expect(textOf(ask.messages.at(-1)!)).toMatch(/No tool rounds are left for this verification/)
    expect(result.diagnostics?.stops).toEqual([])
  })

  it('reports honest exhaustion: a candidate with no budget left is unverified, never a pass', async () => {
    const { provider, input } = await setup(
      planned({
        turns: stalling,
        final: { ...twoCandidates, candidates: [candidate()], ...statuses(1, []) },
      }),
    )
    const result = await runEffect(reviewWith(input, { budget: { maxRequests: 2 } }))
    expect(provider.requests.filter(isVerifier)).toHaveLength(0)
    expect(result.findings).toEqual([])
    expect(result.complete).toBe(false)
    expect(result.rejected).toEqual([
      {
        title: 'findUser can return null',
        reason: 'Not verified because the request budget ran out',
      },
    ])
    expect(result.summary).toMatch(/1 possible issue could not be verified, so it is not reported/)
    expect(result.diagnostics?.stops).toEqual(
      expect.arrayContaining([
        { stage: 'investigation', code: 'requests' },
        { stage: 'verification', code: 'requests' },
      ]),
    )
  })

  it('returns finished work when a verifier is still running at the wall-time limit', async () => {
    const plan = planned({ final: { ...twoCandidates, candidates: [candidate()] } })
    const { input } = await setup((req, i) => (isVerifier(req) ? 'hang' : plan(req, i)))
    const result = await runEffect(reviewWith(input, { budget: { wallSeconds: 3 } }))
    expect(result.complete).toBe(false)
    expect(result.summary).toContain('findUser may now return null.')
    expect(result.rejected).toEqual([
      {
        title: 'findUser can return null',
        reason: expect.stringMatching(/^Not verified because the time limit was reached/),
      },
    ])
    expect(result.diagnostics?.stops).toEqual([{ stage: 'verification', code: 'time' }])
  })

  it('reports a token threshold reached before any verification as incomplete', async () => {
    const { input } = await setup(heavy(planned({ turns: stalling, final: twoCandidates }), 30_000))
    const result = await runEffect(reviewWith(input, { budget: { ...TIGHT, maxTokens: 60_000 } }))
    expect(result.complete).toBe(false)
    expect(result.findings.length + result.rejected.length).toBe(2)
    for (const r of result.rejected) {
      expect(r.reason).toMatch(/^Not verified because /)
    }
    expect(result.diagnostics?.stops.some((s) => s.stage === 'verification')).toBe(true)
  })
})

describe('size-aware defaults', () => {
  it('scales only untouched defaults from the captured work, never above the applicable ceiling', () => {
    expect(sizePass(defaultBudget, 3000, 6, adaptiveKeys)).toMatchObject(standardPass)
    expect(sizePass(defaultBudget, 443_000, 319, adaptiveKeys)).toMatchObject({
      maxTokens: 4_000_000,
      maxToolCalls: 400,
      maxRequests: 240,
      wallSeconds: 3600,
    })
    expect(sizePass(defaultBudget, 442_832, 319, adaptiveKeys, 28_672)).toMatchObject({
      maxTokens: 4_000_000,
      maxRequests: 240,
      maxToolCalls: 400,
      wallSeconds: 3600,
    })
    expect(sizePass(defaultBudget, 3000, 6, adaptiveKeys, 4096)).toMatchObject(standardPass)
    const operator = {
      ...defaultBudget,
      maxRequests: 12,
      maxTokens: 90_000,
      wallSeconds: 50,
      maxToolCalls: 30,
    }
    expect(sizePass(operator, 443_000, 319, adaptiveKeys)).toEqual(operator)
    expect(sizePass(defaultBudget, 250_000, 50, ['maxTokens'])).toEqual({
      ...defaultBudget,
      maxTokens: 3_800_000,
    })
    // A 26-file change on a 32K window: four or so groups that each replay a
    // nearly full window for several rounds. 600k ran out after one group.
    expect(sizePass(defaultBudget, 40_000, 26, adaptiveKeys, 28_672)).toMatchObject({
      maxTokens: 800_000,
      maxRequests: 80,
    })
    expect(sizePass(defaultBudget, 40_000, 26, adaptiveKeys, 1_000_000).maxTokens).toBe(700_000)
    expect(sizePass(defaultBudget, 2000, 3, [])).toEqual(defaultBudget)
  })
  it('protects the full cost of follow up checks before optional reads, even on a tiny pass', () => {
    const hard = hardCeiling({ ...defaultBudget, ...standardPass }, 0)
    expect(beforeChecks(hard, 0, 10, 20_000, true)).toEqual({
      requests: 40,
      toolCalls: 50,
      tokens: 400_000,
      deadline: 0,
    })
    expect(beforeChecks({ ...hard, requests: 3 }, 0, 1, 20_000, true).requests).toBe(1)
  })
  it('lets later groups use spare capacity but never takes back the room for checks', () => {
    const hard = { requests: 100, toolCalls: 200, tokens: 2_000_000, deadline: 1_500_000 }
    const reads = beforeChecks(hard, 0, 6, 50_000)
    const u = at({})
    for (let jobs = 77; jobs > 0; jobs--) {
      const slot = jobCeiling(reads, u, READ, jobs, 10_000, 1000)
      const calls = Math.min(2, slot.requests - u.requests)
      expect(calls).toBeGreaterThan(0)
      u.requests += calls
      if (calls === 2) {
        u.toolCalls += 3
      }
      u.tokens += 10_000
      u.now += calls * 1000
    }
    expect(u.requests).toBe(88)
    expect(hard.toolCalls - u.toolCalls).toBeGreaterThanOrEqual(18)
    expect(hard.tokens - u.tokens).toBeGreaterThanOrEqual(300_000)
    expect(hard.deadline - u.now).toBeGreaterThanOrEqual(360_000)
  })
  it('admits a severity ordered prefix when only a few checks fit', () => {
    const hard = { requests: 2, toolCalls: 20, tokens: 10_000, deadline: 1000 }
    expect(jobCeiling(hard, at({}), CHECK, 20, 5000, 100).requests).toBe(1)
    expect(jobCeiling(hard, at({ requests: 1 }), CHECK, 19, 5000, 100).requests).toBe(2)
    expect(jobCeiling({ ...hard, requests: 20 }, at({}), CHECK, 20, 7000, 100).tokens).toBe(10_000)
  })
})
