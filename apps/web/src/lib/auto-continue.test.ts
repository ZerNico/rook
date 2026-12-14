import { describe, expect, it } from 'vitest'
import {
  autoContinueModel,
  effectivePassLimit,
  nextPassToFollow,
  parseTotalTokens,
} from './auto-continue'
import { canContinue } from './series'
import { makeReview } from '../test/factories'
import type { Review } from '@rook/core'

const auto = (over: Partial<NonNullable<Review['autoContinue']>> = {}) => ({
  maxTotalTokens: 400_000,
  usedTokens: 120_000,
  status: 'active' as const,
  ...over,
})
const series = (over: Partial<NonNullable<Review['series']>> = {}) => ({
  pass: 1,
  completedFiles: 3,
  totalFiles: 9,
  reviewedLines: 100,
  priorFindings: 0,
  canContinue: true,
  ...over,
})

describe('parseTotalTokens', () => {
  it('has no default: empty is an error, not a number', () => {
    expect(parseTotalTokens('')).toHaveProperty('error')
    expect(parseTotalTokens('   ')).toHaveProperty('error')
  })

  it('accepts whole numbers in range, tolerating grouping', () => {
    expect(parseTotalTokens('1000')).toEqual({ value: 1000 })
    expect(parseTotalTokens(' 250,000 ')).toEqual({ value: 250_000 })
    expect(parseTotalTokens('20 000 000')).toEqual({ value: 20_000_000 })
  })

  it.each(['999', '20000001', '0', '1e6', '1.5', '-5000', 'abc', '12k', '99999999999999999999'])(
    'rejects %s',
    (text) => {
      expect(parseTotalTokens(text)).toHaveProperty('error')
    },
  )
})

describe('effectivePassLimit', () => {
  it('is the smaller of the total and the per-review limit, and unknown without the limit', () => {
    expect(effectivePassLimit(1_000_000, 500_000)).toBe(500_000)
    expect(effectivePassLimit(100_000, 500_000)).toBe(100_000)
    expect(effectivePassLimit(100_000, undefined)).toBeUndefined()
  })
})

describe('autoContinueModel', () => {
  it('is absent for a review without a budget', () => {
    expect(autoContinueModel(makeReview())).toBeUndefined()
  })

  it('shows reported spend against the budget', () => {
    const model = autoContinueModel(makeReview({ autoContinue: auto() }))
    expect(model).toMatchObject({
      status: 'active',
      used: '120,000',
      max: '400,000',
      spendKnown: true,
      reached: false,
      running: true,
    })
  })

  it('says unknown spend is unknown, and never calls a stopped series clean', () => {
    const model = autoContinueModel(
      makeReview({ autoContinue: auto({ usedTokens: null, status: 'unknown' }) }),
    )
    expect(model?.used).toBe('unknown')
    expect(model?.spendKnown).toBe(false)
    expect(model?.running).toBe(false)
    for (const status of ['limit', 'stalled', 'unknown'] as const) {
      expect(autoContinueModel(makeReview({ autoContinue: auto({ status }) }))?.detail).toContain(
        'Some changes were not reviewed',
      )
    }
  })

  it('flags spend at or over the budget', () => {
    expect(
      autoContinueModel(
        makeReview({ autoContinue: auto({ usedTokens: 400_000, status: 'limit' }) }),
      )?.reached,
    ).toBe(true)
  })
})

describe('nextPassToFollow', () => {
  const handedOver = makeReview({
    id: 'p1',
    phase: 'incomplete',
    autoContinue: auto(),
    series: series({ nextId: 'p2' }),
  })

  it('follows the queued pass for a reader who watched this one run', () => {
    expect(nextPassToFollow(true, handedOver)).toBe('p2')
  })

  it('never moves a reader who did not watch it run', () => {
    expect(nextPassToFollow(false, handedOver)).toBeUndefined()
  })

  it('does not follow while this pass is still running', () => {
    expect(nextPassToFollow(true, { ...handedOver, phase: 'investigating' })).toBeUndefined()
  })

  it('only follows a pass Rook queued itself under an active budget', () => {
    expect(nextPassToFollow(true, { ...handedOver, autoContinue: undefined })).toBeUndefined()
    for (const status of ['complete', 'limit', 'stalled', 'unknown', 'stopped'] as const) {
      expect(
        nextPassToFollow(true, { ...handedOver, autoContinue: auto({ status }) }),
      ).toBeUndefined()
    }
    expect(
      nextPassToFollow(true, { ...handedOver, series: series({ nextId: undefined }) }),
    ).toBeUndefined()
  })
})

describe('manual continue while Rook continues', () => {
  it('is withheld only while auto-continue is active', () => {
    const base = makeReview({ phase: 'incomplete', series: series() })
    expect(canContinue(base)).toBe(true)
    expect(canContinue({ ...base, autoContinue: auto({ status: 'active' }) })).toBe(false)
    expect(canContinue({ ...base, autoContinue: auto({ status: 'limit' }) })).toBe(true)
  })
})
