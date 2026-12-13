import { describe, expect, it } from 'vitest'
import { searchPositiveInt, searchString } from './search'
import { safeRedirect } from './guards'

describe('search helpers', () => {
  it('read typed fields from untyped URL data', () => {
    const search = { q: 'cache', n: '12', m: 7, empty: '', list: ['a'] }
    expect(searchString(search, 'q')).toBe('cache')
    expect(searchString(search, 'empty')).toBeUndefined()
    expect(searchString(search, 'list')).toBeUndefined()
    expect(searchString(search, 'missing')).toBeUndefined()
    expect(searchPositiveInt(search, 'n')).toBe(12)
    expect(searchPositiveInt(search, 'm')).toBe(7)
    expect(searchPositiveInt({ n: '-3' }, 'n')).toBeUndefined()
    expect(searchPositiveInt({ n: '1.5' }, 'n')).toBeUndefined()
    expect(searchPositiveInt({ n: 'abc' }, 'n')).toBeUndefined()
  })

  it('tolerate non-object input', () => {
    expect(searchString(undefined, 'q')).toBeUndefined()
    expect(searchString(null, 'q')).toBeUndefined()
    expect(searchString('x', 'q')).toBeUndefined()
  })
})

describe('safeRedirect', () => {
  it('only allows same-app paths and never loops back into auth pages', () => {
    expect(safeRedirect('/reviews/abc?tab=diff')).toBe('/reviews/abc?tab=diff')
    expect(safeRedirect('//evil.test')).toBeUndefined()
    expect(safeRedirect('/\n/evil.test')).toBeUndefined()
    expect(safeRedirect(String.raw`/\evil.test`)).toBeUndefined()
    expect(safeRedirect('https://evil.test')).toBeUndefined()
    expect(safeRedirect('/login?redirect=/x')).toBeUndefined()
    expect(safeRedirect('/setup')).toBeUndefined()
    expect(safeRedirect(42)).toBeUndefined()
  })
})
