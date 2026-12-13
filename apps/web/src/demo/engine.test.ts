import { describe, expect, it } from 'vitest'
import { createDemoEngine } from './engine'
import { SCENARIOS } from './fixtures'
import { anchorState, parseDiff } from '../lib/diff'
import { isActive } from '../lib/review'
import { buildTimeline } from '../lib/timeline'

function setup() {
  let t = Date.parse('2026-12-13T10:00:00Z')
  const engine = createDemoEngine(() => t)
  return {
    engine,
    advance(ms: number) {
      t += ms
      engine.tick()
    },
    get: (id: string) => engine.getReviews().find((r) => r.id === id)!,
  }
}

describe('demo engine', () => {
  it('seeds a realistic history: a regression, a clean pass and an incomplete run', () => {
    const { engine } = setup()
    const reviews = engine.getReviews()
    expect(reviews.map((r) => r.phase).sort()).toEqual(['completed', 'completed', 'incomplete'])
    const incomplete = reviews.find((r) => r.phase === 'incomplete')!
    expect(incomplete.result?.complete).toBe(false)
    expect(incomplete.result?.findings).toHaveLength(0)
    expect(incomplete.result?.usage.inputTokens).toBeNull()
    // Illustrative diagnostics agree with the run totals and name what stopped it.
    const d = incomplete.result?.diagnostics
    expect(d?.stops).toContainEqual({ stage: 'investigation', code: 'requests' })
    expect(Object.values(d!.stages).reduce((n, s) => n + s.toolCalls, 0)).toBe(
      incomplete.result?.usage.toolCalls,
    )
    // Historical-style runs without diagnostics stay in the seed set.
    expect(reviews.some((r) => r.result && !r.result.diagnostics)).toBe(true)
  })

  it('progresses the regression run through every phase to a verified finding', () => {
    const s = setup()
    const id = s.engine.start('regression')
    expect(s.get(id).phase).toBe('queued')

    s.advance(8000)
    expect(s.get(id).phase).toBe('investigating')
    expect(isActive(s.get(id).phase)).toBe(true)

    s.advance(10_000)
    expect(s.get(id).phase).toBe('verifying')
    expect(s.get(id).result).toBeUndefined() // nothing is shown as a finding before verification ends

    s.advance(20_000)
    const done = s.get(id)
    expect(done.phase).toBe('completed')
    expect(done.preview).toBe(true)
    expect(done.result?.findings).toHaveLength(1)

    const ids = done.activity.map((a) => a.id)
    expect(ids).toEqual([...ids].sort((a, b) => a - b))
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('anchors the finding to an added line of the demo diff', () => {
    const s = setup()
    const id = s.engine.start('regression')
    s.advance(40_000)
    const r = s.get(id)
    const files = parseDiff(r.diff)
    for (const f of r.result!.findings) {
      expect(anchorState(files, f.path, f.line)).toBe('added')
    }
  })

  it('stays quiet on the guarded paired case', () => {
    const s = setup()
    const id = s.engine.start('clean')
    s.advance(40_000)
    const r = s.get(id)
    expect(r.phase).toBe('completed')
    expect(r.result?.findings).toEqual([])
    expect(r.result?.rejected.length).toBeGreaterThan(0)
  })

  it('fails loudly without a result when the provider keeps rate limiting', () => {
    const s = setup()
    const id = s.engine.start('provider-failure')
    s.advance(14_000)
    expect(s.get(id).activity.some((a) => /retrying/i.test(a.message))).toBe(true)
    s.advance(40_000)
    const r = s.get(id)
    expect(r.phase).toBe('failed')
    expect(r.result).toBeUndefined()
    expect(r.error).toMatch(/not a clean review/i)
    const tl = buildTimeline(r, Date.now())
    expect(tl.end.kind).toBe('failed')
  })

  it('can be cancelled mid-run and then stops advancing', () => {
    const s = setup()
    const id = s.engine.start('regression')
    s.advance(9000)
    s.engine.cancel(id)
    expect(s.get(id).phase).toBe('cancelled')
    const count = s.get(id).activity.length
    s.advance(60_000)
    expect(s.get(id).activity).toHaveLength(count)
    expect(s.get(id).phase).toBe('cancelled')
  })

  it('pauses and speeds up on a virtual clock', () => {
    const s = setup()
    const id = s.engine.start('regression')
    s.engine.setPaused(true)
    s.advance(60_000)
    expect(s.get(id).phase).toBe('queued')
    s.engine.setPaused(false)
    s.engine.setSpeed(10)
    s.advance(3000) // 30 virtual seconds
    expect(s.get(id).phase).toBe('completed')
  })

  it('re-runs the same scenario with a fresh review', () => {
    const s = setup()
    const first = s.engine.start('provider-failure')
    s.advance(40_000)
    const again = s.engine.retry(first)
    expect(again).toBeDefined()
    expect(again).not.toBe(first)
    expect(s.get(again!).pr.title).toBe(SCENARIOS['provider-failure'].pr.title)
  })

  it('resets to the seeded history', () => {
    const s = setup()
    s.engine.start('clean')
    s.engine.reset()
    expect(s.engine.getReviews()).toHaveLength(3)
  })
})
