import { Schema } from 'effect'
import { describe, expect, it } from 'vitest'
import { ReviewResult } from './schemas'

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
})
