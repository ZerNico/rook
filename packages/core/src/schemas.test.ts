import { Schema } from 'effect'
import { describe, expect, it } from 'vitest'
import { ReviewResult } from './schemas'

/** A stored result that holds these findings and nothing else of interest. */
const result = (findings: ReadonlyArray<object>) => ({
  summary: 'Summary',
  walkthrough: [],
  findings,
  rejected: [],
  skipped: [],
  complete: true,
  usage: { inputTokens: 1, outputTokens: 1, toolCalls: 0 },
})

describe('stored review results', () => {
  it('decode results written before per-file line counts and newer stop codes', () => {
    const old = {
      summary: 'Earlier summary',
      walkthrough: [],
      findings: [],
      rejected: [],
      skipped: [{ path: 'a.ts', reason: 'partly reviewed: more context was needed' }],
      complete: false,
      usage: { inputTokens: 1, outputTokens: 1, toolCalls: 0 },
      diagnostics: {
        stages: {
          investigation: { requests: 1, toolCalls: 0, inputTokens: 1, outputTokens: 1 },
          synthesis: { requests: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
          verification: { requests: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
        },
        stops: [{ stage: 'investigation', code: 'needs-context' }],
      },
    }
    expect(Schema.decodeUnknownSync(ReviewResult)(old).skipped).toEqual(old.skipped)
    const current = {
      ...old,
      skipped: [{ path: 'a.ts', reason: 'not reviewed: x', lines: 12 }],
      diagnostics: {
        ...old.diagnostics,
        stops: [
          { stage: 'investigation', code: 'no-progress' },
          { stage: 'investigation', code: 'context-unavailable' },
          { stage: 'investigation', code: 'rounds' },
        ],
      },
    }
    expect(Schema.decodeUnknownSync(ReviewResult)(current).skipped[0]?.lines).toBe(12)
  })

  it('decode findings written before and after the marker for a corrected trigger', () => {
    const decode = Schema.decodeUnknownOption(ReviewResult)
    const finding = {
      path: 'src/users.ts',
      line: 6,
      title: 'findUser can return null',
      severity: 'major',
      explanation: 'Caller dereferences the result.',
      failureScenario: 'Unknown id. TypeError in caller.',
      evidence: ['src/users.ts:6 returns null'],
    }
    // A finding stored before the marker existed has no such field and loads as it is.
    const older = decode(result([finding]))
    expect(older._tag === 'Some' ? older.value.findings : undefined).toEqual([finding])
    const marked = decode(result([{ ...finding, triggerCorrected: true }]))
    expect(marked._tag === 'Some' ? marked.value.findings[0]?.triggerCorrected : undefined).toBe(
      true,
    )
    // Only true is ever written. Anything else is not a finding Rook stored.
    expect(decode(result([{ ...finding, triggerCorrected: 'yes' }]))._tag).toBe('None')
  })
})
