import { describe, expect, it } from 'vitest'
import type { Publication, Review } from '@rook/core'
import { publishTarget, spansPasses } from './publish'
import { makeReview } from '../test/factories'

const DIGEST = 'c'.repeat(64)

const done = (over: Partial<Review> = {}): Review =>
  makeReview({
    phase: 'completed',
    result: {
      summary: 'ok',
      walkthrough: [],
      findings: [],
      rejected: [],
      skipped: [],
      complete: true,
      usage: { inputTokens: null, outputTokens: null, toolCalls: 0 },
    },
    ...over,
  })

const plan = (over: Partial<Publication> = {}): Publication => ({
  confirmation: DIGEST,
  body: 'body',
  comments: [{ path: 'a.ts', line: 1, body: 'x' }],
  ...over,
})

describe('publishTarget', () => {
  it('returns the digest and the number of inline comments for an eligible review', () => {
    expect(publishTarget(done(), plan())).toEqual({
      confirmation: DIGEST,
      comments: 1,
      passes: undefined,
      description: false,
    })
  })

  it('flags a description edit only for a non-blank description section', () => {
    expect(publishTarget(done(), plan({ description: 'Adds a retry.' }))?.description).toBe(true)
    expect(publishTarget(done(), plan({ description: '' }))?.description).toBe(false)
    expect(publishTarget(done(), plan({ description: '  \n' }))?.description).toBe(false)
    expect(publishTarget(done(), plan())?.description).toBe(false)
  })

  it('carries the pass count only for a multi-pass plan', () => {
    expect(publishTarget(done(), plan({ passes: 3 }))?.passes).toBe(3)
    expect(publishTarget(done(), plan({ passes: 1 }))?.passes).toBeUndefined()
  })

  it.each([
    ['no plan', done(), undefined],
    ['no confirmation', done(), plan({ confirmation: undefined })],
    ['an empty confirmation', done(), plan({ confirmation: '' })],
    ['already published', done({ preview: false }), plan()],
    ['not completed', done({ phase: 'incomplete' }), plan()],
    ['a draft', done({ pr: { ...makeReview().pr, draft: true } }), plan()],
    ['a fork', done({ pr: { ...makeReview().pr, fork: true } }), plan()],
    ['no result', done({ result: undefined }), plan()],
  ])('is not publishable with %s', (_name, review, publication) => {
    expect(publishTarget(review, publication)).toBeUndefined()
  })

  it('is not publishable when analysis did not complete', () => {
    const base = done()
    const review = { ...base, result: { ...base.result!, complete: false } }
    expect(publishTarget(review, plan())).toBeUndefined()
  })
})

describe('spansPasses', () => {
  it('is true only for more than one pass', () => {
    expect(spansPasses(undefined)).toBe(false)
    expect(spansPasses({})).toBe(false)
    expect(spansPasses({ passes: 1 })).toBe(false)
    expect(spansPasses({ passes: 2 })).toBe(true)
  })
})
