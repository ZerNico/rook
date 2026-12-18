// Budget scheduling against a local scripted provider: investigation keeps to its share, the
// final answer and severity-ordered verification keep their reserve under tight request, tool and
// reported-token limits, and real exhaustion stays visibly incomplete.
import { afterEach, describe, expect, it } from 'vitest'
import { cases } from '../../../evals/cases'
import type { ChatRequest, Json, Script, ScriptReply } from '../../../evals/scripted-provider'
import { reviewWith, runEffect } from '../src/index'
import { defaultBudget } from '../src/policy'
import {
  ADAPTIVE_SHARE,
  FINAL_OUTPUT,
  INITIAL_GROWTH,
  INVESTIGATION_SHARE,
  EXPECTED_CANDIDATES,
  ROUND_OUTPUT,
  affordablePrompt,
  sizePass,
  adaptivePool,
  adaptiveKeys,
  standardPass,
  hardCeiling,
  fairShare,
  investigationCeiling,
  lateCandidates,
  roundStop,
  verificationReserve,
} from '../src/schedule'
import { candidate, makeRepo, planned, startScriptedProvider, statuses, textOf } from './helpers'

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
    if (typeof reply === 'object' && ('content' in reply || 'toolCalls' in reply)) {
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
  { name: 'readFile', arguments: { path: 'src/users.ts', startLine: 1 + i, endLine: 20 + i } },
  { name: 'readFile', arguments: { path: 'src/greeting.ts', startLine: 1 + i, endLine: 20 + i } },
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
  it('gives investigation an explicit share and keeps the rest for verification', () => {
    const budget = { ...defaultBudget, ...TIGHT }
    const c = investigationCeiling(budget, 0, 20_000)
    expect(c.requests).toBe(Math.floor(16 * INVESTIGATION_SHARE))
    expect(c.toolCalls).toBe(Math.floor(32 * INVESTIGATION_SHARE))
    expect(c.tokens).toBe(Math.floor(180_000 * INVESTIGATION_SHARE))
    expect(c.deadline).toBe(300_000 * INVESTIGATION_SHARE)
    const reserve = verificationReserve(budget, 2, 20_000)
    expect(reserve.requests).toBe(4)
    expect(c.requests + reserve.requests).toBeLessThanOrEqual(16)
    expect(c.tokens + reserve.tokens).toBeLessThanOrEqual(180_000)
    // No candidates, nothing held back; tiny budgets still keep one request for a verdict.
    expect(verificationReserve(budget, 0, 20_000).requests).toBe(0)
    expect(verificationReserve({ ...budget, maxRequests: 2 }, 1, 1).requests).toBe(1)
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
    // The default budget's investigation share bounds a third-share part far below a 1M window.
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

  it('shares what is left fairly, with a minimum of requests per item', () => {
    const pool = { requests: 10, toolCalls: 20, tokens: 100_000, deadline: 1000 }
    const u = { requests: 2, toolCalls: 4, tokens: 20_000, now: 200 }
    expect(fairShare(pool, u, 4, 2)).toEqual({
      requests: 4,
      toolCalls: 8,
      tokens: 40_000,
      deadline: 400,
    })
    expect(fairShare(pool, { ...u, requests: 9 }, 4, 2).requests).toBe(10)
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
  return { content: JSON.stringify({ ...twoCandidates, candidates: [candidate()] }) }
}

describe('budget scheduling (scripted provider)', () => {
  it('finalizes and verifies in severity order within 16 requests, 32 tools and 180k tokens', async () => {
    const { provider, input } = await setup(
      heavy(
        planned({
          turns: stalling,
          final: twoCandidates,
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
    const finals = provider.requests.filter((r) => !isVerifier(r) && r.response_format)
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
    expect(d.stops.filter((s) => s.stage === 'investigation')).toHaveLength(1)
    // Investigation stayed within its share of requests, including its answer.
    expect(d.stages.investigation.requests).toBeLessThanOrEqual(
      Math.floor(16 * INVESTIGATION_SHARE),
    )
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
      if (!req.response_format) {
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
        content: JSON.stringify({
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
        }),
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
      (r) => !isVerifier(r) && r.response_format && !userText(r).includes('## Cross-part check'),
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
    // Later parts may reclaim verification headroom, but never what the expected candidates
    // need. A part that read past its share was measured before the candidate appeared, and the
    // room it left for later parts stays theirs. The candidate above was still verified.
    const held = verificationReserve({ ...defaultBudget, ...TIGHT }, 2, 0).requests
    expect(d.stages.investigation.requests).toBeLessThanOrEqual(16 - held)
    expect(d.stops.every((s) => s.stage === 'investigation')).toBe(true)
  })

  it('uses a final answer given directly as JSON without a separate answer request', async () => {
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
        final: { ...twoCandidates, candidates: [candidate()] },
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
      planned({ turns: stalling, final: { ...twoCandidates, candidates: [candidate()] } }),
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
  it('reclaims spare investigation room without stealing existing verification reserves', () => {
    const limits = { ...defaultBudget, ...standardPass }
    const initial = investigationCeiling(limits, 0, 20_000)
    const hard = hardCeiling(limits, 0)
    const available = adaptivePool(initial, hard, limits, 0, 20_000)
    expect(available.tokens).toBeGreaterThan(initial.tokens)
    // Five expected candidates already hold the whole verification share of the clock.
    expect(available.deadline).toBe(initial.deadline)
    const protectedPool = adaptivePool(initial, hard, limits, 5, 20_000)
    const reserve = verificationReserve(limits, 10, 20_000)
    expect(protectedPool.tokens + reserve.tokens).toBeLessThanOrEqual(hard.tokens)
    expect(protectedPool.deadline + reserve.ms).toBeLessThanOrEqual(hard.deadline)
  })
  it('releases requests and tool calls past the initial share when parts need more context', () => {
    // Reported large run: 77 groups, stuck at the 65-request share after 34
    // groups and 3 candidates while verification headroom sat unused.
    const limits = {
      ...defaultBudget,
      maxRequests: 100,
      maxToolCalls: 200,
      maxTokens: 2_000_000,
      wallSeconds: 1500,
      maxVerifications: 6,
    }
    const initial = investigationCeiling(limits, 0, 50_000)
    const hard = hardCeiling(limits, 0)
    expect(initial.requests).toBe(65)
    // The measured rate expects 4 more, the floor holds EXPECTED_CANDIDATES.
    const late = lateCandidates(3, 34, 43)
    expect(late).toBe(EXPECTED_CANDIDATES)
    const pool = adaptivePool(initial, hard, limits, 3, 50_000, late)
    const reserve = verificationReserve(limits, 3 + late, 50_000)
    expect(pool.requests).toBe(Math.min(Math.floor(100 * ADAPTIVE_SHARE), 100 - reserve.requests))
    expect(pool.requests).toBeGreaterThan(initial.requests)
    expect(pool.requests + reserve.requests).toBeLessThanOrEqual(hard.requests)
    expect(pool.toolCalls).toBeGreaterThan(initial.toolCalls)
    expect(pool.toolCalls + reserve.toolCalls).toBeLessThanOrEqual(hard.toolCalls)
    expect(pool.tokens + reserve.tokens).toBeLessThanOrEqual(hard.tokens)
    // A quiet start still holds the expected reserve; a high measured rate holds more.
    expect(lateCandidates(0, 10, 60)).toBe(EXPECTED_CANDIDATES)
    expect(lateCandidates(4, 2, 8)).toBe(16)
    const small = { ...limits, maxRequests: 20, maxToolCalls: 40 }
    const smallHard = hardCeiling(small, 0)
    const smallInitial = investigationCeiling(small, 0, 50_000)
    const busy = adaptivePool(smallInitial, smallHard, small, 4, 50_000, lateCandidates(4, 2, 8))
    expect(busy.requests + verificationReserve(small, 6, 50_000).requests).toBeLessThanOrEqual(20)
    expect(busy.requests).toBeGreaterThanOrEqual(smallInitial.requests)
    // Never lowers the original pool.
    const none = adaptivePool(initial, hard, { ...limits, maxRequests: 4 }, 0, 50_000)
    expect(none.requests).toBeGreaterThanOrEqual(initial.requests)
  })
})
