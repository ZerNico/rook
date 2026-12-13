import { describe, expect, it } from 'vitest'
import type { Snapshot } from '@rook/core'
import { mergeSnapshot, pickNewerReview } from './queries'
import { act, at, makeReview } from '../test/factories'

const snap = (cursor: number, ...reviews: Array<ReturnType<typeof makeReview>>): Snapshot => ({
  cursor,
  reviews,
  repositories: [],
  providers: [],
})

describe('pickNewerReview', () => {
  it('never lets a late response overwrite a newer revision', () => {
    const newer = makeReview({ phase: 'verifying', updatedAt: at(60) })
    const stale = makeReview({ phase: 'investigating', updatedAt: at(30) })
    expect(pickNewerReview(newer, stale)).toBe(newer)
    expect(pickNewerReview(stale, newer)).toBe(newer)
  })

  it('prefers the copy with more activity when timestamps tie', () => {
    const full = makeReview({
      updatedAt: at(5),
      activity: [act(1, 1, 'preparing', 'a'), act(2, 2, 'preparing', 'b')],
    })
    const partial = makeReview({ updatedAt: at(5), activity: [act(2, 2, 'preparing', 'b')] })
    expect(pickNewerReview(full, partial)).toBe(full)
    expect(pickNewerReview(partial, full)).toBe(full)
  })

  it('accepts the first copy', () => {
    const r = makeReview()
    expect(pickNewerReview(undefined, r)).toBe(r)
  })
})

describe('mergeSnapshot', () => {
  it('keeps the newer review and the highest cursor', () => {
    const live = snap(9, makeReview({ id: 'a', phase: 'completed', updatedAt: at(50) }))
    const late = snap(7, makeReview({ id: 'a', phase: 'verifying', updatedAt: at(20) }))
    const merged = mergeSnapshot(live, late)
    expect(merged.reviews[0]?.phase).toBe('completed')
    expect(merged.cursor).toBe(9)
  })

  it('follows the server for membership: new reviews appear, removed ones go', () => {
    const old = snap(1, makeReview({ id: 'a' }), makeReview({ id: 'gone' }))
    const next = snap(2, makeReview({ id: 'a' }), makeReview({ id: 'b' }))
    expect(mergeSnapshot(old, next).reviews.map((r) => r.id)).toEqual(['a', 'b'])
  })
})
