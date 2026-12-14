import { describe, expect, it } from 'vitest'
import {
  activityNotice,
  normalizeActivity,
  phaseCounts,
  countLabel,
  countShort,
  progressCount,
  readCount,
  reviewElapsedMs,
  sortFindings,
  statusLabel,
} from './review'
import { act, at, makeReview } from '../test/factories'

const f = (severity: 'critical' | 'major' | 'minor', path: string, line: number) => ({
  severity,
  path,
  line,
})

const files = (completed: number) => ({ files: { completed, total: 319 } })

describe('review helpers', () => {
  it('only reports a count when the latest activity has a real one', () => {
    const none = makeReview({
      phase: 'investigating',
      activity: [act(1, 1, 'investigating', 'Read')],
    })
    expect(progressCount(none)).toBeUndefined()
    const some = makeReview({
      phase: 'verifying',
      activity: [act(1, 1, 'verifying', 'a', { completed: 2, total: 5 })],
    })
    expect(progressCount(some)).toEqual({ completed: 2, total: 5, kind: 'checks' })
    const done = makeReview({
      phase: 'completed',
      activity: [act(1, 1, 'verifying', 'a', { completed: 5, total: 5 })],
    })
    expect(progressCount(done)).toBeUndefined()
  })

  it('keeps the newest real counters through tool and note rows that carry none', () => {
    const review = makeReview({
      phase: 'investigating',
      activity: [
        act(1, 1, 'investigating', 'Investigating part 12 of 77', {
          ...files(75),
          completed: 11,
          total: 77,
        }),
        act(2, 2, 'investigating', 'Read', { tool: 'readFile', path: 'a.ts' }),
        act(3, 3, 'investigating', 'Search', { tool: 'searchCode' }),
        act(4, 4, 'investigating', 'Part 12: checked 4 of 5 file entries'),
      ],
    })
    expect(progressCount(review)).toEqual({ completed: 75, total: 319, kind: 'files' })
    expect(phaseCounts(review).units).toEqual({ completed: 11, total: 77, kind: 'groups' })
    // A newer counter replaces it, even with tool rows in between.
    const next = {
      ...review,
      activity: [
        ...review.activity,
        act(5, 5, 'investigating', 'Investigating part 13 of 77', {
          ...files(80),
          completed: 12,
          total: 77,
        }),
        act(6, 6, 'investigating', 'Read', { tool: 'readFile', path: 'b.ts' }),
      ],
    }
    expect(progressCount(next)).toEqual({ completed: 80, total: 319, kind: 'files' })
    expect(phaseCounts(next).units?.completed).toBe(12)
  })

  it('skips a malformed newer counter for the last valid one and never borrows another phase', () => {
    const review = makeReview({
      phase: 'investigating',
      activity: [
        act(1, 1, 'investigating', 'ok', { files: { completed: 10, total: 319 } }),
        act(2, 2, 'investigating', 'bad', { files: { completed: 400, total: 319 } }),
      ],
    })
    expect(progressCount(review)?.completed).toBe(10)
    const verifying = makeReview({
      phase: 'verifying',
      activity: [
        act(1, 1, 'investigating', 'ok', { files: { completed: 319, total: 319 } }),
        act(2, 2, 'verifying', 'Checking'),
      ],
    })
    expect(progressCount(verifying)).toBeUndefined()
  })

  it('prefers checked files over an all-or-nothing group counter on new activity', () => {
    const count = readCount({
      phase: 'investigating',
      completed: 0,
      total: 12,
      files: { completed: 76, total: 319 },
    })
    expect(countShort(count!)).toBe('76/319 files')
    expect(countLabel(count!)).toBe('76 of 319 files')
  })

  it('labels investigation counters as groups, distinct from verification checks', () => {
    const groups = makeReview({
      phase: 'investigating',
      activity: [act(1, 1, 'investigating', 'Group 2', { completed: 1, total: 4 })],
    })
    const count = progressCount(groups)!
    expect(count).toEqual({ completed: 1, total: 4, kind: 'groups' })
    expect(countLabel(count)).toBe('1 of 4 groups')
    expect(countShort(count)).toBe('1/4 groups')
    const checks = progressCount(
      makeReview({
        phase: 'verifying',
        activity: [act(2, 2, 'verifying', 'v', { completed: 1, total: 3 })],
      }),
    )!
    expect(countLabel(checks)).toBe('1 of 3 checked')
    expect(countShort(checks)).toBe('1/3 checks')
    expect(countLabel({ completed: 0, total: 1, kind: 'groups' })).toBe('0 of 1 group')
  })

  it('drops counters that are malformed instead of drawing them', () => {
    const bad = [
      { completed: 5, total: 3 },
      { completed: -1, total: 3 },
      { completed: 1.5, total: 3 },
      { completed: 0, total: 0 },
      { completed: Number.NaN, total: 3 },
      { completed: 1, total: undefined },
    ]
    for (const c of bad) {
      expect(readCount({ phase: 'investigating', ...c })).toBeUndefined()
    }
    expect(readCount({ phase: 'investigating', completed: 3, total: 3 })?.completed).toBe(3)
    expect(readCount(undefined)).toBeUndefined()
  })

  it('detects retry and provider waiting from the latest message only while active', () => {
    const retrying = makeReview({
      phase: 'investigating',
      activity: [act(1, 1, 'investigating', 'Provider returned 429, retrying in 6s')],
    })
    expect(activityNotice(retrying)).toBe('retrying')
    const waiting = makeReview({
      phase: 'investigating',
      activity: [act(1, 1, 'investigating', 'Waiting for provider: rate limit')],
    })
    expect(activityNotice(waiting)).toBe('waiting-provider')
    const old = makeReview({
      phase: 'investigating',
      activity: [act(1, 1, 'investigating', 'retrying'), act(2, 2, 'investigating', 'Read a.ts')],
    })
    expect(activityNotice(old)).toBeUndefined()
    expect(
      activityNotice(
        makeReview({ phase: 'failed', activity: [act(1, 1, 'investigating', 'retrying')] }),
      ),
    ).toBeUndefined()
  })

  it('computes elapsed from creation to now while active and to the last update after', () => {
    const active = makeReview({ phase: 'investigating', createdAt: at(0), updatedAt: at(10) })
    expect(reviewElapsedMs(active, Date.parse(at(40)))).toBe(40_000)
    const finished = makeReview({ phase: 'completed', createdAt: at(0), updatedAt: at(10) })
    expect(reviewElapsedMs(finished, Date.parse(at(999)))).toBe(10_000)
  })

  it('labels previews as preview ready, never as published', () => {
    expect(statusLabel(makeReview({ phase: 'completed', preview: true }))).toBe('Review complete')
    expect(statusLabel(makeReview({ phase: 'completed', preview: false }))).toBe('Published')
    expect(statusLabel(makeReview({ phase: 'incomplete' }))).toBe('Incomplete')
    expect(statusLabel(makeReview({ phase: 'completed', preview: false, error: 'x' }))).toBe(
      'Check publication',
    )
  })

  it('sorts findings by severity, then location', () => {
    const sorted = sortFindings([
      f('minor', 'a', 1),
      f('critical', 'z', 9),
      f('major', 'b', 3),
      f('major', 'b', 2),
    ])
    expect(sorted.map((x) => `${x.severity}:${x.path}:${x.line}`)).toEqual([
      'critical:z:9',
      'major:b:2',
      'major:b:3',
      'minor:a:1',
    ])
  })

  it('dedupes activity by id', () => {
    const a = act(1, 1, 'preparing', 'x')
    expect(normalizeActivity([a, a, act(0, 0, 'queued', 'q')]).map((x) => x.id)).toEqual([0, 1])
  })
})
