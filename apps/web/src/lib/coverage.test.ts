import { describe, expect, it } from 'vitest'
import type { ReviewCoverage } from '@rook/core'
import { coverageModel } from './coverage'

const full: ReviewCoverage = {
  groupsPlanned: 3,
  groupsCompleted: 3,
  filesPlanned: 40,
  filesCompleted: 40,
  changedLines: 1200,
  reviewedLines: 1200,
  contextRetries: 1,
  contextWindowTokens: 32_768,
}

describe('coverageModel', () => {
  it('omits historical results that never recorded coverage', () => {
    expect(coverageModel(undefined)).toBeUndefined()
    expect(coverageModel({ complete: true })).toBeUndefined()
  })

  it('ignores malformed counters instead of showing zeros', () => {
    expect(
      coverageModel({ complete: true, coverage: { ...full, filesPlanned: -1 } }),
    ).toBeUndefined()
    expect(
      coverageModel({ complete: true, coverage: { ...full, changedLines: 1.5 } }),
    ).toBeUndefined()
    expect(
      coverageModel({ complete: true, coverage: { ...full, groupsCompleted: Number.NaN } }),
    ).toBeUndefined()
    expect(
      coverageModel({ complete: true, coverage: { ...full, contextWindowTokens: Infinity } }),
    ).toBeUndefined()
  })

  it('lists the reported totals without claiming certainty when everything ran', () => {
    const m = coverageModel({ complete: true, coverage: full })!
    expect(m.partial).toBe(false)
    expect(m.rows.map((r) => [r.key, r.value])).toEqual([
      ['files', '40 of 40'],
      ['lines', '1,200 of 1,200'],
      ['groups', '3 of 3'],
      ['retries', '1'],
      ['window', '32,768 tokens'],
    ])
    expect(m.note).toMatch(/don’t prove nothing was missed/)
  })

  it('marks anything short of the plan as partial', () => {
    const m = coverageModel({ complete: false, coverage: { ...full, groupsCompleted: 2 } })!
    expect(m.partial).toBe(true)
    expect(m.rows.find((r) => r.key === 'groups')?.short).toBe(true)
    expect(m.rows.find((r) => r.key === 'files')?.short).toBe(false)
    expect(m.note).toMatch(/wasn’t reviewed/)
  })

  it('is partial when the run is incomplete even if the counters look full', () => {
    expect(coverageModel({ complete: false, coverage: full })!.partial).toBe(true)
  })
})
