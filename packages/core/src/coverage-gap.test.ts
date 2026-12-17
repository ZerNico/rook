import { describe, expect, it } from 'vitest'
import { GAP_PUBLISH_SHARE, publishableGap } from './coverage-gap'

const diagnostics = (codes: Array<string> = ['needs-context', 'tokens']) => ({
  stops: codes.map((code) => ({ stage: 'investigation', code })),
})
const result = (reviewed: number, over: Partial<Parameters<typeof publishableGap>[0]> = {}) => ({
  complete: false,
  coverage: {
    groupsPlanned: 4,
    groupsCompleted: 3,
    filesPlanned: 10,
    filesCompleted: 9,
    changedLines: 1000,
    reviewedLines: reviewed,
    contextRetries: 0,
    contextWindowTokens: 1_000_000,
  },
  findings: [] as Array<unknown>,
  rejected: [] as Array<{ reason: string }>,
  skipped: [
    {
      path: 'src/stuck.ts',
      reason: 'not reviewed: more context was needed and the token budget ran out',
      lines: 1000 - reviewed,
    },
  ],
  diagnostics: diagnostics(),
  ...over,
})

describe('publishableGap', () => {
  it('posts an unfinished review that checked at least the threshold share of lines', () => {
    expect(GAP_PUBLISH_SHARE).toBe(0.8)
    expect(publishableGap(result(800))).toEqual({
      reviewedLines: 800,
      changedLines: 1000,
      files: [
        {
          path: 'src/stuck.ts',
          lines: 200,
          reason: 'not reviewed: more context was needed and the token budget ran out',
        },
      ],
      unverified: 0,
    })
    expect(publishableGap(result(799))).toBeUndefined()
  })

  it('posts below the threshold when there is a verified finding', () => {
    expect(publishableGap(result(100, { findings: [{}] }))?.reviewedLines).toBe(100)
  })

  it('counts unverified possible issues, from the ledger or older reasons', () => {
    const rejected = [{ reason: 'Not verified because x' }, { reason: 'Ruled out. y' }]
    expect(publishableGap(result(900, { rejected }))?.unverified).toBe(1)
    const withLedger = result(900)
    expect(
      publishableGap({ ...withLedger, coverage: { ...withLedger.coverage, unverified: 3 } })
        ?.unverified,
    ).toBe(3)
  })

  it('never posts a review whose gap it cannot name in full', () => {
    // Files left out for size limits have no line count.
    expect(publishableGap(result(950, { diagnostics: diagnostics(['coverage']) }))).toBeUndefined()
    // Missing lines that no listed file accounts for.
    expect(publishableGap(result(950, { skipped: [] }))).toBeUndefined()
    // Older results without a ledger or diagnostics.
    expect(publishableGap(result(950, { coverage: undefined }))).toBeUndefined()
    expect(publishableGap(result(950, { diagnostics: undefined }))).toBeUndefined()
    // A contradictory ledger.
    const r = result(950)
    expect(
      publishableGap({ ...r, coverage: { ...r.coverage, reviewedLines: 1200 } }),
    ).toBeUndefined()
  })

  it('leaves a complete review alone', () => {
    const r = result(1000, { skipped: [] })
    expect(
      publishableGap({
        ...r,
        complete: true,
        coverage: { ...r.coverage, groupsCompleted: 4, filesCompleted: 10 },
      }),
    ).toBeUndefined()
  })

  it('posts a fully covered review whose only gap is unverified issues', () => {
    const gap = publishableGap(
      result(1000, { skipped: [], rejected: [{ reason: 'Not verified because time' }] }),
    )
    expect(gap).toMatchObject({ files: [], unverified: 1, reviewedLines: 1000 })
  })

  it('measures the share over the lines this run was responsible for', () => {
    // A follow-up push reused 950 unchanged lines and checked none of the 50 new ones.
    const followUp = result(950)
    const reused = { ...followUp, coverage: { ...followUp.coverage, reusedLines: 950 } }
    expect(publishableGap(reused)).toBeUndefined()
    // Even a verified finding does not make a run that checked no new line postable.
    expect(publishableGap({ ...reused, findings: [{}] })).toBeUndefined()
    // 40 of 50 new lines checked is 80% of this run's own work.
    const most = result(990)
    expect(
      publishableGap({ ...most, coverage: { ...most.coverage, reusedLines: 950 } })?.reviewedLines,
    ).toBe(990)
  })

  it('names an uncovered file without changed lines, such as a pure rename', () => {
    const r = result(1000, {
      skipped: [
        {
          path: 'src/renamed.ts',
          reason: 'not reviewed: more context was needed and the token budget ran out',
          lines: 0,
        },
      ],
    })
    expect(publishableGap(r)?.files).toEqual([
      {
        path: 'src/renamed.ts',
        lines: 0,
        reason: 'not reviewed: more context was needed and the token budget ran out',
      },
    ])
  })

  it('does not post a gap it cannot name at all', () => {
    expect(publishableGap(result(1000, { skipped: [] }))).toBeUndefined()
  })
})
