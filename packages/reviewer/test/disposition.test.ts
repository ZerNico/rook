import { describe, expect, it } from 'vitest'
import { MAX_NEED, dispositionsOf } from '../src/disposition'

const checked = (id: number) => ({ id, status: 'checked' as const })
const open = (id: number, target = 'parseConfig') => ({
  id,
  status: 'open' as const,
  need: { kind: 'symbol' as const, target },
})

describe('dispositionsOf', () => {
  it('accepts a complete unique partition and keeps only checked entries as checked', () => {
    const d = dispositionsOf(
      [checked(1), open(2), { id: 3, status: 'blocked', reason: 'Excluded file' }],
      3,
    )!
    expect([...d.checked]).toEqual([1])
    expect([...d.needs]).toEqual([[2, { kind: 'symbol', target: 'parseConfig' }]])
    expect([...d.blocked]).toEqual([3])
  })

  it.each([
    ['a missing entry', [checked(1)]],
    ['a duplicate', [checked(1), checked(1), checked(2)]],
    ['an ID past the inventory', [checked(1), checked(2), checked(3)]],
    ['an ID below 1', [checked(0), checked(1), checked(2)]],
    ['a fractional ID', [checked(1), checked(1.5)]],
  ])('rejects %s', (_, files) => {
    expect(dispositionsOf(files, 2)).toBeUndefined()
  })

  it('keeps an open entry without a usable need open, without inventing one', () => {
    const d = dispositionsOf(
      [
        { id: 1, status: 'open', need: null },
        { id: 2, status: 'open', need: { kind: 'path', target: '   ' } },
      ],
      2,
    )!
    expect([...d.needs]).toEqual([
      [1, undefined],
      [2, undefined],
    ])
    expect(d.checked.size).toBe(0)
  })

  it('bounds and flattens model-written needs', () => {
    const d = dispositionsOf([open(1, `a\n\nb ${'x'.repeat(500)}`)], 1)!
    const need = d.needs.get(1)!
    expect(need.target.startsWith('a b x')).toBe(true)
    expect(need.target).toHaveLength(MAX_NEED)
  })

  it('accepts an empty inventory only with no entries', () => {
    expect(dispositionsOf([], 0)).toBeDefined()
    expect(dispositionsOf([checked(1)], 0)).toBeUndefined()
  })
})
