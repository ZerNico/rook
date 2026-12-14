// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ReviewTimeline } from './timeline'
import { act, at, makeReview } from '../test/factories'

const NOW = Date.parse(at(100))

afterEach(cleanup)

const phase = (name: string) =>
  screen.getByRole('button', { name: new RegExp(name) }).closest('li')!

/** A 77-part investigation 20 parts in, each part with a read and a search between its notes. */
const long = () => {
  const activity = [act(1, 1, 'preparing', 'Resolved merge base')]
  for (let part = 1; part <= 20; part++) {
    const base = 10 + part * 4
    activity.push(
      act(2 + part * 4, base, 'investigating', `Investigating part ${part} of 77`, {
        files: { completed: part * 4, total: 319 },
        completed: part - 1,
        total: 77,
      }),
      act(3 + part * 4, base + 1, 'investigating', 'Read', {
        tool: 'readFile',
        path: `src/p${part}.ts`,
      }),
      act(4 + part * 4, base + 2, 'investigating', 'Search', { tool: 'searchCode' }),
      act(5 + part * 4, base + 3, 'investigating', `Investigated part ${part} of 77`),
    )
  }
  return makeReview({ phase: 'investigating', activity })
}

const livePanel = (container: HTMLElement) => {
  const panel = container.querySelector('[data-live-panel]')
  if (!panel) {
    throw new Error('no live panel')
  }
  return panel
}

describe('ReviewTimeline live run', () => {
  it('leads with the real counters and the newest step, without a tall gradient', () => {
    const { container } = render(<ReviewTimeline review={long()} now={NOW} />)
    const panel = livePanel(container)
    expect(panel.textContent).toContain('80 of 319 files')
    expect(panel.textContent).toContain('19 of 77 groups')
    expect(panel.textContent).toContain('Investigated part 20 of 77')
    expect(panel.textContent).not.toContain('%')
    expect(container.querySelector('[class*="bg-linear"]')).toBeNull()
  })

  it('keeps the counters on screen when the newest step is a tool call', () => {
    const review = long()
    const tool = {
      ...review,
      activity: [
        ...review.activity,
        act(500, 200, 'investigating', 'Read', { tool: 'readFile', path: 'src/latest.ts' }),
      ],
    }
    const { container } = render(<ReviewTimeline review={tool} now={NOW} />)
    const panel = livePanel(container)
    expect(panel.textContent).toContain('80 of 319 files')
    expect(panel.textContent).toContain('src/latest.ts')
  })

  it('bounds the recent rows and opens older events in a scrollable region', () => {
    const { container } = render(<ReviewTimeline review={long()} now={NOW} />)
    const items = () => container.querySelectorAll('li li')
    expect(items().length).toBeLessThanOrEqual(6)
    const toggle = screen.getByRole('button', { name: /Show \d+ earlier events/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    const region = screen.getByRole('region', { name: 'Earlier activity' })
    expect(region.querySelectorAll('li').length).toBeGreaterThan(40)
    expect(region.className).toContain('overflow-y-auto')
    fireEvent.click(screen.getByRole('button', { name: 'Hide earlier events' }))
    expect(screen.getByRole('button', { name: /Show \d+ earlier events/ })).toBeTruthy()
  })

  it('adds no nested accordion: only phases and the earlier-events toggle are buttons', () => {
    render(<ReviewTimeline review={long()} now={NOW} />)
    const names = screen.getAllByRole('button').map((b) => b.textContent)
    expect(names.some((n) => /Read \d+ files?|Searched code/.test(n ?? ''))).toBe(false)
  })

  it('shows no panel for a finished phase', () => {
    const done = long()
    const { container } = render(
      <ReviewTimeline review={{ ...done, phase: 'completed' }} now={NOW} />,
    )
    expect(container.querySelector('[data-live-panel]')).toBeNull()
  })
})

describe('ReviewTimeline partial phases', () => {
  const review = makeReview({
    phase: 'incomplete',
    activity: [
      act(1, 1, 'investigating', 'Group 8 of 14', { completed: 8, total: 14 }),
      act(2, 5, 'verifying', 'Checking one', { completed: 0, total: 1 }),
    ],
  })

  it('shows an unfinished phase as partial, not as a green check', () => {
    const { container } = render(<ReviewTimeline review={review} now={NOW} />)
    for (const name of ['Investigation', 'Verification']) {
      const li = phase(name)
      expect(li.getAttribute('data-state')).toBe('partial')
      expect(li.querySelector('.text-warning')).not.toBeNull()
      expect(li.querySelector('.text-success')).toBeNull()
    }
    expect(container.querySelector('li[data-state="done"] .text-success')).not.toBeNull()
    expect(screen.getByText('8 of 14 groups · not all finished')).toBeTruthy()
    expect(screen.getByText('0 of 1 checked')).toBeTruthy()
  })

  it('states the shortfall to assistive tech', () => {
    render(<ReviewTimeline review={review} now={NOW} />)
    expect(phase('Verification').textContent).toContain('Not all finished.')
  })

  it('states each count once instead of repeating it on every step', () => {
    render(<ReviewTimeline review={review} now={NOW} />)
    expect(screen.queryByText('8/14 groups')).toBeNull()
    expect(screen.queryByText('0/1')).toBeNull()
    expect(screen.getAllByText(/8 of 14/)).toHaveLength(1)
  })

  it('keeps the recorded steps available when a partial phase is opened', () => {
    render(<ReviewTimeline review={review} now={NOW} />)
    fireEvent.click(screen.getByRole('button', { name: /Investigation/ }))
    expect(screen.getByText('Group 8 of 14')).toBeTruthy()
  })

  it('keeps a finished phase done', () => {
    const done = makeReview({
      phase: 'completed',
      activity: [act(1, 5, 'verifying', 'Checked', { completed: 2, total: 2 })],
    })
    render(<ReviewTimeline review={done} now={NOW} />)
    expect(phase('Verification').getAttribute('data-state')).toBe('done')
  })
})
