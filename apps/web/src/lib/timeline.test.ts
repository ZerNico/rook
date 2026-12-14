import { describe, expect, it } from 'vitest'
import { buildTimeline } from './timeline'
import { act, at, makeReview } from '../test/factories'

const NOW = Date.parse(at(100))

describe('buildTimeline', () => {
  it('groups consecutive tool calls and counts them per phase', () => {
    const review = makeReview({
      phase: 'investigating',
      activity: [
        act(1, 1, 'preparing', 'Resolved merge base'),
        act(2, 5, 'investigating', 'Read', { tool: 'readFile', path: 'a.ts' }),
        act(3, 6, 'investigating', 'Read', { tool: 'readFile', path: 'b.ts' }),
        act(4, 7, 'investigating', 'foo( in **', { tool: 'searchCode' }),
        act(5, 9, 'investigating', 'Read', { tool: 'readFile', path: 'c.ts' }),
      ],
    })
    const model = buildTimeline(review, NOW)
    const inv = model.groups.find((g) => g.key === 'investigating')!
    expect(inv.entries.map((e) => e.kind === 'tools' && `${e.tool}:${e.items.length}`)).toEqual([
      'readFile:2',
      'searchCode:1',
      'readFile:1',
    ])
    expect(inv.summary).toBe('3 reads · 1 search')
    expect(inv.state).toBe('active')
    expect(model.activeKey).toBe('investigating')
  })

  it('marks earlier phases done and later phases pending while running', () => {
    const review = makeReview({
      phase: 'investigating',
      activity: [act(1, 1, 'preparing', 'x'), act(2, 4, 'investigating', 'y')],
    })
    const states = buildTimeline(review, NOW).groups.map((g) => [g.key, g.state])
    expect(states).toEqual([
      ['queued', 'done'],
      ['preparing', 'done'],
      ['investigating', 'active'],
      ['verifying', 'pending'],
    ])
  })

  it('reports verification as completed of total from real counters', () => {
    const review = makeReview({
      phase: 'verifying',
      activity: [
        act(1, 1, 'investigating', 'read', { tool: 'readFile', path: 'a.ts' }),
        act(2, 5, 'verifying', 'Checking one', { completed: 0, total: 3 }),
        act(3, 8, 'verifying', 'Checking two', { completed: 2, total: 3 }),
      ],
    })
    const v = buildTimeline(review, NOW).groups.find((g) => g.key === 'verifying')!
    expect(v.completed).toBe(2)
    expect(v.total).toBe(3)
    expect(v.summary).toBe('2 of 3 checked')
    expect(v.entries.every((e) => e.kind === 'verification')).toBe(true)
  })

  it('does not invent progress for open-ended investigation', () => {
    const review = makeReview({
      phase: 'investigating',
      activity: [act(1, 1, 'investigating', 'Read', { tool: 'readFile', path: 'a.ts' })],
    })
    const inv = buildTimeline(review, NOW).groups.find((g) => g.key === 'investigating')!
    expect(inv.completed).toBeUndefined()
    expect(inv.total).toBeUndefined()
  })

  it('reports investigation groups separately from verification checks', () => {
    const review = makeReview({
      phase: 'verifying',
      activity: [
        act(1, 2, 'investigating', 'Group 1 of 3', { completed: 0, total: 3 }),
        act(2, 4, 'investigating', 'Read', {
          tool: 'readFile',
          path: 'a.ts',
          completed: 1,
          total: 3,
        }),
        act(3, 6, 'investigating', 'Group 3 of 3', { completed: 2, total: 3 }),
        act(4, 9, 'verifying', 'Checking one', { completed: 0, total: 2 }),
      ],
    })
    const groups = buildTimeline(review, NOW).groups
    const inv = groups.find((g) => g.key === 'investigating')!
    const ver = groups.find((g) => g.key === 'verifying')!
    expect(inv.countKind).toBe('groups')
    expect(inv.summary).toBe('1 read · 2 of 3 groups · not all finished')
    expect(ver.countKind).toBe('checks')
    expect(ver.summary).toBe('0 of 2 checked')
    const notes = inv.entries.filter((e) => e.kind === 'note')
    expect(notes.map((e) => e.kind === 'note' && e.count?.completed)).toEqual([0, 2])
  })

  it('keeps the phase counters through later rows without one and tallies tools alone', () => {
    const review = makeReview({
      phase: 'investigating',
      activity: [
        act(1, 1, 'investigating', 'Investigating part 2 of 77', {
          files: { completed: 75, total: 319 },
          completed: 1,
          total: 77,
        }),
        act(2, 2, 'investigating', 'Read', { tool: 'readFile', path: 'a.ts' }),
        act(3, 3, 'investigating', 'Part 2: checked 3 of 4 file entries'),
      ],
    })
    const inv = buildTimeline(review, NOW).groups.find((g) => g.key === 'investigating')!
    expect(inv.counts.files).toEqual({ completed: 75, total: 319, kind: 'files' })
    expect(inv.counts.units).toEqual({ completed: 1, total: 77, kind: 'groups' })
    expect(inv.summary).toBe('1 read · 75 of 319 files')
    expect(inv.tally).toBe('1 read')
  })

  it('does not treat the last investigation group as a finished phase', () => {
    const review = makeReview({
      phase: 'investigating',
      activity: [act(1, 2, 'investigating', 'Group 3 of 3', { completed: 3, total: 3 })],
    })
    const inv = buildTimeline(review, NOW).groups.find((g) => g.key === 'investigating')!
    expect(inv.state).toBe('active')
    expect(inv.summary).toBe('3 of 3 groups')
  })

  it('ignores a malformed investigation counter', () => {
    const review = makeReview({
      phase: 'investigating',
      activity: [act(1, 2, 'investigating', 'Group', { completed: 9, total: 3 })],
    })
    const inv = buildTimeline(review, NOW).groups.find((g) => g.key === 'investigating')!
    expect(inv.total).toBeUndefined()
    expect(inv.summary).toBe('1 step')
  })

  it('marks a passed phase partial when its own counter stopped short', () => {
    const review = makeReview({
      phase: 'completed',
      activity: [
        act(1, 2, 'investigating', 'Group 8', { completed: 8, total: 14 }),
        act(2, 9, 'verifying', 'Checking', { completed: 0, total: 1 }),
      ],
    })
    const model = buildTimeline(review, NOW)
    const states = model.groups.map((g) => [g.key, g.state])
    expect(states).toContainEqual(['investigating', 'partial'])
    expect(states).toContainEqual(['verifying', 'partial'])
    expect(states).toContainEqual(['preparing', 'done'])
    const inv = model.groups.find((g) => g.key === 'investigating')!
    expect(inv.summary).toBe('8 of 14 groups · not all finished')
    // The history is kept: the counter and its entries are untouched.
    expect(inv.completed).toBe(8)
    expect(inv.entries).toHaveLength(1)
    expect(model.groups.find((g) => g.key === 'verifying')?.summary).toBe('0 of 1 checked')
  })

  it('keeps finished phases done and never calls an active one partial', () => {
    const finished = makeReview({
      phase: 'completed',
      activity: [
        act(1, 2, 'investigating', 'Group 3', { completed: 3, total: 3 }),
        act(2, 9, 'verifying', 'Checked', { completed: 2, total: 2 }),
      ],
    })
    expect(buildTimeline(finished, NOW).groups.every((g) => g.state === 'done')).toBe(true)
    const running = makeReview({
      phase: 'verifying',
      activity: [
        act(1, 2, 'investigating', 'Group 3', { completed: 3, total: 3 }),
        act(2, 9, 'verifying', 'Checking', { completed: 0, total: 2 }),
      ],
    })
    const states = buildTimeline(running, NOW).groups.map((g) => [g.key, g.state])
    expect(states).toContainEqual(['investigating', 'done'])
    expect(states).toContainEqual(['verifying', 'active'])
  })

  it('leaves failed and stopped phases as they were, and claims nothing without a counter', () => {
    const failed = makeReview({
      phase: 'failed',
      error: 'boom',
      activity: [act(1, 2, 'verifying', 'Checking', { completed: 0, total: 2 })],
    })
    expect(buildTimeline(failed, NOW).groups.find((g) => g.key === 'verifying')?.state).toBe(
      'failed',
    )
    const plain = makeReview({
      phase: 'incomplete',
      activity: [act(1, 2, 'verifying', 'Checking')],
    })
    expect(buildTimeline(plain, NOW).groups.find((g) => g.key === 'verifying')?.state).toBe('done')
    expect(buildTimeline(plain, NOW).end.kind).toBe('incomplete')
  })

  it('deduplicates replayed activity and orders by id', () => {
    const a = act(2, 5, 'investigating', 'Read', { tool: 'readFile', path: 'a.ts' })
    const review = makeReview({
      phase: 'investigating',
      activity: [a, act(1, 1, 'preparing', 'p'), a],
    })
    const inv = buildTimeline(review, NOW).groups.find((g) => g.key === 'investigating')!
    expect(inv.entries).toHaveLength(1)
    expect(inv.entries[0]?.kind === 'tools' && inv.entries[0].items).toHaveLength(1)
  })

  it('distinguishes preview ready, incomplete, failed, cancelled and superseded ends', () => {
    const kinds = (['completed', 'incomplete', 'failed', 'cancelled', 'superseded'] as const).map(
      (phase) =>
        buildTimeline(makeReview({ phase, error: phase === 'completed' ? undefined : 'boom' }), NOW)
          .end.kind,
    )
    expect(kinds).toEqual(['preview-ready', 'incomplete', 'failed', 'cancelled', 'superseded'])
    expect(buildTimeline(makeReview({ phase: 'completed', preview: false }), NOW).end.kind).toBe(
      'published',
    )
    expect(buildTimeline(makeReview({ phase: 'failed', error: 'boom' }), NOW).end.detail).toBe(
      'boom',
    )
  })

  it('flags a completed run that recorded an error as needing a publication check', () => {
    const review = makeReview({
      phase: 'completed',
      preview: false,
      error: 'GitHub rejected the review',
    })
    const end = buildTimeline(review, NOW).end
    expect(end.kind).toBe('failed')
    expect(end.label).toBe('Check publication')
    expect(end.detail).toBe('GitHub rejected the review')
  })

  it('marks the phase that failed, not the whole run', () => {
    const review = makeReview({
      phase: 'failed',
      error: 'timeout',
      activity: [
        act(1, 1, 'preparing', 'p'),
        act(2, 4, 'investigating', 'Read', { tool: 'readFile', path: 'a.ts' }),
      ],
    })
    const states = buildTimeline(review, NOW).groups.map((g) => [g.key, g.state])
    expect(states).toContainEqual(['preparing', 'done'])
    expect(states).toContainEqual(['investigating', 'failed'])
    expect(states).toContainEqual(['verifying', 'pending'])
  })

  it('treats a completed run with no recorded activity as fully done', () => {
    const model = buildTimeline(makeReview({ phase: 'completed' }), NOW)
    expect(model.groups.every((g) => g.state === 'done')).toBe(true)
    expect(model.activeKey).toBeUndefined()
  })

  it('computes phase durations from activity timestamps', () => {
    const review = makeReview({
      phase: 'completed',
      updatedAt: at(30),
      activity: [
        act(1, 2, 'preparing', 'a'),
        act(2, 6, 'preparing', 'b'),
        act(3, 10, 'investigating', 'c'),
        act(4, 25, 'verifying', 'd', { completed: 1, total: 1 }),
      ],
    })
    const g = buildTimeline(review, NOW).groups
    expect(g.find((x) => x.key === 'preparing')?.durationMs).toBe(8000)
    expect(g.find((x) => x.key === 'investigating')?.durationMs).toBe(15_000)
    expect(g.find((x) => x.key === 'verifying')?.durationMs).toBe(5000)
  })

  it('only includes publishing when a run actually published', () => {
    const preview = buildTimeline(makeReview({ phase: 'completed' }), NOW)
    expect(preview.groups.some((g) => g.key === 'publishing')).toBe(false)
    const published = buildTimeline(
      makeReview({
        phase: 'completed',
        preview: false,
        activity: [act(1, 1, 'publishing', 'Posting review')],
      }),
      NOW,
    )
    expect(published.groups.some((g) => g.key === 'publishing')).toBe(true)
  })
})
