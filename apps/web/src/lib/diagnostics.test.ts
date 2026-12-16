import { describe, expect, it } from 'vitest'
import type { ReviewDiagnostics } from '@rook/core'
import { diagnosticsModel, stopHeadline } from './diagnostics'

const usage = (requests = 1, toolCalls = 0, i: number | null = 10, o: number | null = 5) => ({
  requests,
  toolCalls,
  inputTokens: i,
  outputTokens: o,
})

const full: ReviewDiagnostics = {
  stages: {
    investigation: usage(40, 2, null, null),
    synthesis: usage(0, 0, null, null),
    verification: usage(3, 4, 12_400, 900),
  },
  stops: [],
}

describe('diagnosticsModel', () => {
  it('omits historical results that never recorded diagnostics', () => {
    expect(diagnosticsModel(undefined)).toBeUndefined()
    expect(diagnosticsModel({})).toBeUndefined()
    expect(diagnosticsModel({ diagnostics: null })).toBeUndefined()
    expect(diagnosticsModel({ diagnostics: { stops: [] } })).toBeUndefined()
  })

  it('lists each stage with honest unknown token counts', () => {
    const m = diagnosticsModel({ diagnostics: full })!
    expect(m.stopped).toBe(false)
    expect(m.stages.map((s) => [s.label, s.activity, s.tokens])).toEqual([
      ['Investigation', '40 requests · 2 tool calls', 'unknown in / unknown out'],
      ['Cross-file check', '0 requests · 0 tool calls', 'unknown in / unknown out'],
      ['Verification', '3 requests · 4 tool calls', '12,400 in / 900 out'],
    ])
  })

  it('labels incomplete reported totals without substituting zero for missing usage', () => {
    const investigation = {
      ...usage(5, 2, null, null),
      reported: { inputTokens: 12_345, outputTokens: 789, missingRequests: 1 },
    }
    const model = diagnosticsModel({
      diagnostics: { ...full, stages: { ...full.stages, investigation } },
    })
    expect(model?.stages[0].tokens).toBe('at least 12,345 in / 789 out · 1 request missing usage')
  })

  it('uses singular nouns and reports partly unknown tokens', () => {
    const m = diagnosticsModel({
      diagnostics: { ...full, stages: { ...full.stages, synthesis: usage(1, 1, 7, null) } },
    })!
    expect(m.stages[1].activity).toBe('1 request · 1 tool call')
    expect(m.stages[1].tokens).toBe('7 in / unknown out')
  })

  it('says which cap ended an investigation that left files open', () => {
    const m = diagnosticsModel({
      diagnostics: {
        ...full,
        stops: [
          { stage: 'investigation', code: 'needs-context' },
          { stage: 'investigation', code: 'tokens' },
          { stage: 'investigation', code: 'no-progress' },
          { stage: 'investigation', code: 'context-unavailable' },
          { stage: 'investigation', code: 'rounds' },
        ],
      },
    })!
    expect(m.stops).toEqual([
      'Investigation: some files still needed more context, so they do not count as reviewed.',
      'Investigation: the next step exceeded the available token budget.',
      'Investigation: the last tool round found no new code to read.',
      'Investigation: the code an entry needs could not be read.',
      'Investigation: the planned tool rounds were used up.',
    ])
    for (const sentence of m.stops) {
      expect(sentence).not.toMatch(/[;\u2013\u2014]/)
    }
  })

  it('names the stage and the limit in plain language, once each', () => {
    const m = diagnosticsModel({
      diagnostics: {
        ...full,
        stops: [
          { stage: 'investigation', code: 'requests' },
          { stage: 'investigation', code: 'requests' },
          { stage: 'verification', code: 'budget-reserve' },
        ],
      },
    })!
    expect(m.stopped).toBe(true)
    expect(m.stops).toEqual([
      'Investigation: too few requests remained for the next step.',
      'Verification: Rook stopped early to keep budget for the remaining stages.',
    ])
    expect(m.stages[0].stops).toHaveLength(1)
    expect(m.stages[1].stops).toEqual([])
    for (const s of m.stops) {
      expect(s).not.toMatch(/budget-reserve|invalid-output/)
    }
  })

  it('covers every known stop code without leaking the raw code', () => {
    const codes = [
      'requests',
      'tokens',
      'tools',
      'time',
      'turns',
      'output',
      'context',
      'verifications',
      'coverage',
      'provider',
      'invalid-output',
      'budget-reserve',
    ] as const
    const m = diagnosticsModel({
      diagnostics: { ...full, stops: codes.map((code) => ({ stage: 'synthesis', code })) },
    })!
    expect(m.stops).toHaveLength(codes.length)
    for (const s of m.stops) {
      expect(s).toMatch(/^Cross-file check: .+\.$/)
      expect(s).not.toMatch(/limit this version does not describe/)
    }
  })

  it('degrades gracefully for codes and stages from a newer server', () => {
    const m = diagnosticsModel({
      diagnostics: {
        ...full,
        stops: [
          { stage: 'investigation', code: 'brand-new' },
          { stage: 'planning', code: 'time' },
        ],
      },
    })!
    expect(m.stops).toEqual(['Investigation: a limit this version does not describe was reached.'])
  })

  it('skips malformed stage counters instead of showing zeros', () => {
    const m = diagnosticsModel({
      diagnostics: {
        ...full,
        stages: {
          ...full.stages,
          investigation: { requests: -1, toolCalls: 2, inputTokens: null, outputTokens: null },
          synthesis: { requests: 1, toolCalls: 0, inputTokens: 1.5, outputTokens: null },
        },
      },
    })!
    expect(m.stages.map((s) => s.key)).toEqual(['verification'])
    expect(
      diagnosticsModel({
        diagnostics: {
          stages: { investigation: { requests: Number.NaN } },
          stops: [],
        },
      }),
    ).toBeUndefined()
  })
})

describe('stopHeadline', () => {
  it('is empty when nothing stopped', () => {
    expect(stopHeadline(undefined)).toBeUndefined()
    expect(stopHeadline(diagnosticsModel({ diagnostics: full }))).toBeUndefined()
  })

  it('shows at most two reasons and counts the rest', () => {
    const m = diagnosticsModel({
      diagnostics: {
        ...full,
        stops: [
          { stage: 'investigation', code: 'time' },
          { stage: 'synthesis', code: 'output' },
          { stage: 'verification', code: 'provider' },
        ],
      },
    })!
    const h = stopHeadline(m)!
    expect(h).toContain('Investigation: the time limit was reached.')
    expect(h).toContain('Cross-file check: the model reply was cut off')
    expect(h).not.toContain('Verification')
    expect(h).toMatch(/1 more reason below\.$/)
  })
})
