import { describe, expect, it } from 'vitest'
import type { ReviewResult } from '@rook/core'
import { changeMapModel, followUpModel } from './follow-up'

const followUp = (
  findings: NonNullable<ReviewResult['followUp']>['findings'],
): Pick<ReviewResult, 'followUp'> => ({
  followUp: {
    previousId: 'prev',
    head: 'a'.repeat(40),
    changedFiles: 4,
    impactedFiles: 2,
    reusedFiles: 30,
    findings,
  },
})
const f = (
  status: NonNullable<ReviewResult['followUp']>['findings'][number]['status'],
  title = status,
) => ({ path: 'src/a.ts', line: 3, title, status })

describe('followUpModel', () => {
  it('is absent without follow-up data', () => {
    expect(followUpModel(undefined)).toBeUndefined()
    expect(followUpModel({})).toBeUndefined()
  })

  it('reports new, impacted and reused coverage as counts', () => {
    const model = followUpModel(followUp([]))
    expect(model?.coverage.map((c) => [c.label, c.value])).toEqual([
      ['New changes', '4'],
      ['Impacted', '2'],
      ['Reused', '30'],
    ])
  })

  it('does not treat unconfirmed or outdated concerns as fixed', () => {
    const model = followUpModel(
      followUp([f('addressed'), f('unconfirmed'), f('outdated'), f('still-present'), f('new')]),
    )
    expect(model?.unresolved).toBe(3)
    expect(model?.groups.map((g) => g.status)).toEqual([
      'still-present',
      'unconfirmed',
      'outdated',
      'new',
      'addressed',
    ])
    const help = Object.fromEntries(model!.groups.map((g) => [g.status, g.help]))
    expect(help['outdated']).toMatch(/can no longer be matched/)
    expect(help['outdated']).toMatch(/Not confirmed as fixed/)
    expect(help['unconfirmed']).toMatch(/could not confirm/)
  })

  it('counts only addressed and new findings as settled', () => {
    expect(followUpModel(followUp([f('addressed'), f('new')]))?.unresolved).toBe(0)
  })
})

describe('changeMapModel', () => {
  it('lists the largest areas first and keeps contract paths as given', () => {
    const model = changeMapModel({
      changeMap: {
        files: 12,
        links: 5,
        contracts: ['packages/api/src/index.ts'],
        areas: [
          { path: 'docs', files: 1 },
          { path: 'apps/web', files: 8 },
          { path: 'apps/server', files: 3 },
        ],
      },
    })
    expect(model?.areas.map((a) => a.path)).toEqual(['apps/web', 'apps/server', 'docs'])
    expect(model?.contracts).toEqual(['packages/api/src/index.ts'])
    expect(model?.stats.map((s) => [s.label, s.value])).toEqual([
      ['Files', '12'],
      ['Links', '5'],
      ['Likely contracts', '1'],
    ])
  })

  it('is absent when the review has no change map', () => {
    expect(changeMapModel({})).toBeUndefined()
  })
})
