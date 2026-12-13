import { describe, expect, it } from 'vitest'
import { Response } from 'effect/ai'
import { defaultBudget } from '../src/policy'
import { diagnosticsOf, makeRun, noteStop, recordUsage, setStage, usageOf } from '../src/run'

const usage = (input: number, output: number) =>
  new Response.Usage({ inputTokens: { total: input }, outputTokens: { total: output } })

describe('review stage diagnostics', () => {
  it('accounts for retries, staged tools and verification without mutating earlier snapshots', () => {
    const run = makeRun(defaultBudget)
    recordUsage(run, usage(1700, 220))
    run.requests++ // failed attempt
    run.toolCalls += 2
    const early = diagnosticsOf(run)
    setStage(run, 'synthesis')
    recordUsage(run, usage(240, 15))
    setStage(run, 'verification')
    recordUsage(run, usage(690, 49))
    run.toolCalls++
    noteStop(run, 'tokens')
    noteStop(run, 'tokens')
    const snapshot = diagnosticsOf(run)
    expect(snapshot).toEqual({
      stages: {
        investigation: { requests: 2, toolCalls: 2, inputTokens: 1700, outputTokens: 220 },
        synthesis: { requests: 1, toolCalls: 0, inputTokens: 240, outputTokens: 15 },
        verification: { requests: 1, toolCalls: 1, inputTokens: 690, outputTokens: 49 },
      },
      stops: [{ stage: 'verification', code: 'tokens' }],
    })
    expect(diagnosticsOf(run)).toEqual(snapshot)
    expect(early.stages.verification.requests).toBe(0)
    expect(early.stops).toEqual([])
    expect(usageOf(run)).toEqual({ inputTokens: 2630, outputTokens: 284, toolCalls: 3 })
  })
  it('keeps missing usage unknown only in the stage that lacked it', () => {
    const run = makeRun(defaultBudget)
    recordUsage(run, undefined)
    recordUsage(run, usage(60, 5))
    setStage(run, 'verification')
    recordUsage(run, usage(40, 5))
    const { stages } = diagnosticsOf(run)
    expect(stages.investigation.inputTokens).toBeNull()
    expect(stages.investigation.outputTokens).toBeNull()
    expect(stages.verification.inputTokens).toBe(40)
    expect(usageOf(run).inputTokens).toBeNull()
    expect(stages.investigation.reported).toEqual({
      inputTokens: 60,
      outputTokens: 5,
      missingRequests: 1,
    })
    expect(usageOf(run).reported).toEqual({
      inputTokens: 100,
      outputTokens: 10,
      missingRequests: 1,
    })
    expect(run.tokensSeen).toBe(110)
  })
})
