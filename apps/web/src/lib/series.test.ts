import { describe, expect, it } from 'vitest'
import type { Review } from '@rook/core'
import { at, makeReview } from '../test/factories'
import {
  buildInbox,
  historyRevisions,
  inboxReviews,
  newerRun,
  reviewHistory,
  SNAPSHOT_LIMIT,
} from './series'
import { postingState } from './review'

const run = (id: string, seconds: number, overrides: Partial<Review> = {}) =>
  makeReview({ id, createdAt: at(seconds), updatedAt: at(seconds), ...overrides })

const passOf = (n: number) => ({
  pass: n,
  completedFiles: 1,
  totalFiles: 2,
  reviewedLines: 1,
  priorFindings: 0,
  canContinue: false,
})

const other = (number: number) => {
  const base = makeReview()
  return { pr: { ...base.pr, number, title: `Other ${number}` } }
}

describe('inboxReviews', () => {
  it('keeps one row per repository and pull request, across every kind of attempt', () => {
    const rows = [
      run('retry-failed', 40, { phase: 'failed', error: 'Provider timed out' }),
      run('push', 30, { phase: 'completed', pr: { ...makeReview().pr, headSha: 'f'.repeat(40) } }),
      run('pass-2', 20, {
        phase: 'completed',
        series: {
          pass: 2,
          previousId: 'pass-1',
          completedFiles: 2,
          totalFiles: 2,
          reviewedLines: 4,
          priorFindings: 0,
          canContinue: false,
        },
      }),
      run('pass-1', 10, {
        phase: 'incomplete',
        series: {
          pass: 1,
          nextId: 'pass-2',
          completedFiles: 1,
          totalFiles: 2,
          reviewedLines: 2,
          priorFindings: 0,
          canContinue: true,
        },
      }),
    ]
    const inbox = buildInbox(rows)
    expect(inbox.rows.map((r) => r.id)).toEqual(['retry-failed'])
    expect(inbox.groups.get('retry-failed')?.records.map((r) => r.id)).toEqual([
      'retry-failed',
      'push',
      'pass-2',
      'pass-1',
    ])
    for (const r of rows) {
      expect(inbox.rowIdOf.get(r.id)).toBe('retry-failed')
    }
  })

  it('separates repositories and pull requests, and keeps the snapshot order', () => {
    const rows = [
      run('a', 30, other(2)),
      run('b', 20, { repo: 'acme/elsewhere' }),
      run('c', 10),
      run('d', 5, other(2)),
    ]
    expect(inboxReviews(rows).map((r) => r.id)).toEqual(['a', 'b', 'c'])
  })

  it('does not depend on the order the snapshot lists runs in', () => {
    const rows = [run('old', 10), run('new', 20), run('mid', 15)]
    expect(inboxReviews(rows).map((r) => r.id)).toEqual(['new'])
    expect(inboxReviews([...rows].reverse()).map((r) => r.id)).toEqual(['new'])
  })

  it('prefers the newer pass when two runs share a start time', () => {
    const rows = [
      run('one', 10, { phase: 'incomplete', series: passOf(1) }),
      run('two', 10, { phase: 'completed', series: passOf(2) }),
    ]
    expect(inboxReviews(rows).map((r) => r.id)).toEqual(['two'])
  })

  it('keeps an active run on the row even when a newer run exists', () => {
    const rows = [
      run('failed-later', 30, { phase: 'failed' }),
      run('running', 20, { phase: 'investigating' }),
      run('older', 10, { phase: 'completed' }),
    ]
    const inbox = buildInbox(rows)
    expect(inbox.rows.map((r) => r.id)).toEqual(['running'])
    // The later failure is still a record, reachable from the history.
    expect(inbox.groups.get('running')?.records[0]?.id).toBe('failed-later')
  })

  it('represents a lone review as itself', () => {
    const only = run('only', 1)
    expect(inboxReviews([only])).toEqual([only])
    expect(inboxReviews([])).toEqual([])
  })
})

const push = (sha: string) => ({ pr: { ...makeReview().pr, headSha: sha.repeat(40) } })

describe('newerRun', () => {
  const old = run('old', 10, { phase: 'completed', ...push('a') })

  it('finds the run the row now stands for when it was filed after the open one', () => {
    const fresh = run('fresh', 20, { phase: 'investigating', ...push('b') })
    expect(newerRun(old, [fresh, old])?.id).toBe('fresh')
    const done = run('done', 30, { phase: 'failed', ...push('b') })
    expect(newerRun(old, [done, fresh, old])?.id).toBe('fresh')
    expect(newerRun(old, [done, old])?.id).toBe('done')
  })

  it('finds nothing for the newest run, an empty snapshot or another pull request', () => {
    const fresh = run('fresh', 20, push('b'))
    expect(newerRun(fresh, [fresh, old])).toBeUndefined()
    expect(newerRun(old, undefined)).toBeUndefined()
    expect(newerRun(old, [old, run('elsewhere', 40, other(9))])).toBeUndefined()
  })

  it('does not point a running run to an older run that is still active', () => {
    const live = run('live', 20, { phase: 'investigating' })
    const older = run('older', 10, { phase: 'queued' })
    expect(newerRun(older, [live, older])?.id).toBe('live')
    expect(newerRun(live, [live, older])).toBeUndefined()
  })

  it('treats a later pass of the same series as a pass, not a newer review', () => {
    const first = run('first', 10, {
      phase: 'incomplete',
      series: { ...passOf(1), nextId: 'second' },
    })
    const second = run('second', 20, {
      phase: 'investigating',
      series: { ...passOf(2), previousId: 'first', nextId: 'third' },
    })
    const third = run('third', 30, {
      phase: 'queued',
      series: { ...passOf(3), previousId: 'second' },
    })
    expect(newerRun(first, [third, second, first])).toBeUndefined()
    // Linked only from the earlier side still counts.
    const unlinked = { ...third, series: passOf(3) }
    expect(newerRun(second, [unlinked, second, first])).toBeUndefined()
    // A new push after the series is a newer review.
    const pushed = run('pushed', 40, { phase: 'queued', ...push('c') })
    expect(newerRun(first, [pushed, third, second, first])?.id).toBe('pushed')
  })
})

describe('reviewHistory', () => {
  const rows = [
    run('latest', 30, { phase: 'failed' }),
    run('middle', 20, { phase: 'completed' }),
    run('first', 10, { phase: 'incomplete' }),
    run('elsewhere', 25, other(9)),
  ]

  it('lists every run of the pull request, newest first, whichever one is open', () => {
    for (const id of ['latest', 'middle', 'first']) {
      const current = rows.find((r) => r.id === id)!
      const history = reviewHistory(current, rows)
      expect(history.records.map((r) => r.id)).toEqual(['latest', 'middle', 'first'])
      expect(history.latestId).toBe('latest')
      expect(history.maybeOlder).toBe(false)
    }
  })

  it('prefers the detail copy of the open review over the snapshot copy', () => {
    const fresh = { ...rows[1], phase: 'incomplete' as const }
    const history = reviewHistory(fresh, rows)
    expect(history.records.find((r) => r.id === 'middle')?.phase).toBe('incomplete')
    expect(history.records).toHaveLength(3)
  })

  it('lists an open review that the snapshot no longer carries, without adding it to the inbox', () => {
    const outside = run('outside', 1)
    const history = reviewHistory(outside, rows.slice(0, 3))
    expect(history.records.map((r) => r.id)).toEqual(['latest', 'middle', 'first', 'outside'])
    expect(buildInbox(rows.slice(0, 3)).rowIdOf.has('outside')).toBe(false)
  })

  it('has just the open review before the snapshot arrives', () => {
    const history = reviewHistory(rows[0], undefined)
    expect(history.records.map((r) => r.id)).toEqual(['latest'])
    expect(history.maybeOlder).toBe(false)
  })

  it('says older runs may exist, rather than that they do, when the snapshot is full', () => {
    const full = Array.from({ length: SNAPSHOT_LIMIT }, (_, i) =>
      run(`n${i}`, 1000 + i, other(100 + i)),
    )
    expect(reviewHistory(rows[0], [...rows, ...full]).maybeOlder).toBe(true)
  })

  it('says older runs may exist when a pass points at an earlier pass that is not loaded', () => {
    const orphan = run('orphan', 40, {
      series: {
        pass: 3,
        previousId: 'missing',
        completedFiles: 1,
        totalFiles: 2,
        reviewedLines: 1,
        priorFindings: 0,
        canContinue: false,
      },
    })
    expect(reviewHistory(orphan, [orphan]).maybeOlder).toBe(true)
  })
})

describe('postingState', () => {
  it.each([
    ['private run', { preview: true, phase: 'completed' as const }, 'private'],
    ['private failure', { preview: true, phase: 'failed' as const }, 'private'],
    ['posted run', { preview: false, phase: 'completed' as const }, 'posted'],
    ['posted with an error', { preview: false, phase: 'completed' as const, error: 'x' }, 'check'],
    ['posting in flight', { preview: false, phase: 'publishing' as const }, 'pending'],
    ['failed before posting', { preview: false, phase: 'failed' as const }, 'none'],
  ])('%s', (_, review, expected) => {
    expect(postingState(review)).toBe(expected)
  })
})

const head = (letter: string) => ({ pr: { ...makeReview().pr, headSha: letter.repeat(40) } })
const linked = (n: number, previousId?: string, nextId?: string) => ({
  ...passOf(n),
  ...(previousId ? { previousId } : null),
  ...(nextId ? { nextId } : null),
})

describe('historyRevisions', () => {
  it('groups records by head commit, newest revision first, and drops nothing', () => {
    const rows = [
      run('b-retry', 40, { ...head('b'), phase: 'failed' }),
      run('a-late', 30, head('a')),
      run('b-first', 20, head('b')),
      run('c', 10, head('c')),
    ]
    const revisions = historyRevisions(rows)
    expect(revisions.map((r) => r.headSha)).toEqual([
      'b'.repeat(40),
      'a'.repeat(40),
      'c'.repeat(40),
    ])
    expect(revisions.map((r) => r.count)).toEqual([2, 1, 1])
    expect(revisions[0]?.newest.id).toBe('b-retry')
    expect(
      revisions.flatMap((r) =>
        r.attempts.flatMap((a) => [a.review.id, ...a.passes.map((p) => p.id)]),
      ),
    ).toHaveLength(rows.length)
  })

  it('keeps retries on one revision as separate attempts, newest first', () => {
    const rows = [
      run('third', 30, { ...head('a'), phase: 'failed' }),
      run('second', 20, { ...head('a'), phase: 'failed' }),
      run('first', 10, { ...head('a'), phase: 'completed' }),
    ]
    const [revision] = historyRevisions(rows)
    expect(revision?.attempts.map((a) => a.review.id)).toEqual(['third', 'second', 'first'])
    expect(revision?.attempts.every((a) => a.passes.length === 0)).toBe(true)
  })

  it('nests the earlier passes of a series under its newest pass, whatever the input order', () => {
    const rows = [
      run('p3', 30, { ...head('a'), series: linked(3, 'p2') }),
      run('p2', 20, { ...head('a'), series: linked(2, 'p1', 'p3') }),
      run('p1', 10, { ...head('a'), series: linked(1, undefined, 'p2') }),
    ]
    for (const input of [rows, [...rows].reverse()]) {
      const [revision] = historyRevisions(input)
      expect(revision?.attempts).toHaveLength(1)
      expect(revision?.attempts[0]?.review.id).toBe('p3')
      expect(revision?.attempts[0]?.passes.map((p) => p.id)).toEqual(['p2', 'p1'])
      expect(revision?.count).toBe(3)
    }
  })

  it('separates a series from the retry that follows it on the same revision', () => {
    const rows = [
      run('retry', 40, { ...head('a'), phase: 'failed' }),
      run('p2', 30, { ...head('a'), series: linked(2, 'p1') }),
      run('p1', 20, { ...head('a'), series: linked(1) }),
    ]
    const [revision] = historyRevisions(rows)
    expect(revision?.attempts.map((a) => a.review.id)).toEqual(['retry', 'p2'])
    expect(revision?.attempts[1]?.passes.map((p) => p.id)).toEqual(['p1'])
  })

  it('shows a pass whose neighbour is not loaded as its own attempt instead of hiding it', () => {
    const rows = [
      run('p3', 30, { ...head('a'), series: linked(3, 'p2') }),
      run('p1', 10, { ...head('a'), series: linked(1) }),
    ]
    const [revision] = historyRevisions(rows)
    expect(revision?.attempts.map((a) => a.review.id)).toEqual(['p3', 'p1'])
  })

  it('does not join passes of different revisions', () => {
    const rows = [
      run('p2', 30, { ...head('b'), series: linked(2, 'p1') }),
      run('p1', 10, { ...head('a'), series: linked(1) }),
    ]
    const revisions = historyRevisions(rows)
    expect(revisions).toHaveLength(2)
    expect(revisions.every((r) => r.attempts.length === 1)).toBe(true)
  })

  it('is empty without records', () => {
    expect(historyRevisions([])).toEqual([])
  })
})
