// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ReviewTimeline } from './timeline'
import { act, at, makeReview } from '../test/factories'

const NOW = Date.parse(at(100))

afterEach(cleanup)

const phase = (name: string) =>
  screen.getByRole('button', { name: new RegExp(name) }).closest('li')!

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
