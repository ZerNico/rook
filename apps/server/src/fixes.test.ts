import { describe, expect, it } from 'vitest'
import { fixCounts } from './fixes'
import type { PublishedReview } from './fixes'

const posted = (title: string, line = 3) => ({ path: 'a.ts', line, title, fingerprint: title })
type Status = NonNullable<PublishedReview['followUp']>[number]['status']
const later = (title: string, status: Status) => ({ path: 'a.ts', title, status })
const push = (
  inline: PublishedReview['inline'],
  followUp: PublishedReview['followUp'] = null,
  number = 1,
): PublishedReview => ({ number, inline, followUp })

const both = (a: Status, b: Status) =>
  fixCounts([push([posted('A')]), push(null, [later('A', a), later('A', b)])]).fixed

describe('fix counts', () => {
  it('counts verified fixes and leaves everything else open or unknown', () => {
    expect(
      fixCounts([
        push([posted('A'), posted('B'), posted('C'), posted('D')]),
        push(null, [
          later('A', 'addressed'),
          later('B', 'still-present'),
          later('C', 'outdated'),
          later('D', 'unconfirmed'),
        ]),
      ]),
    ).toEqual({ posted: 4, fixed: 1, open: 1 })
  })

  it('counts a comment once when it is posted again on another line, and per pull request', () => {
    expect(
      fixCounts([
        push([posted('A')]),
        push([posted('a!', 9)], [later('A', 'still-present')]),
        push([posted('A')], null, 2),
      ]),
    ).toEqual({ posted: 2, fixed: 0, open: 1 })
  })

  it('lets the latest review decide, also when a fixed problem comes back', () => {
    const fixed = push([], [later('A', 'addressed')])
    expect(fixCounts([push([posted('A')]), fixed, push([])]).fixed).toBe(1)
    expect(
      fixCounts([push([posted('A')]), fixed, push([posted('A')], [later('A', 'new')])]),
    ).toEqual({ posted: 1, fixed: 0, open: 0 })
  })

  it('needs every finding with the same title to be fixed', () => {
    expect(both('addressed', 'addressed')).toBe(1)
    expect(both('addressed', 'unconfirmed')).toBe(0)
    expect(both('still-present', 'addressed')).toBe(0)
  })

  it('ignores earlier findings Rook never posted', () => {
    expect(fixCounts([push(null, [later('Private', 'addressed')])])).toEqual({
      posted: 0,
      fixed: 0,
      open: 0,
    })
  })
})
