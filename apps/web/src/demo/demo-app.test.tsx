// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { installBrowserStubs } from '../test/dom'

vi.mock('@tanstack/react-router', async (orig) => ({
  ...(await orig()),
  Link: ({ to, children, ...rest }: { to: string; children: ReactNode }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

import { DemoApp } from './demo-app'

const fetchSpy = vi.fn(() => {
  throw new Error('The demo must not call fetch')
})
const eventSourceSpy = vi.fn(() => {
  throw new Error('The demo must not open an EventSource')
})

beforeEach(() => {
  vi.useFakeTimers()
  installBrowserStubs({ desktop: true, wide: true })
  vi.stubGlobal('fetch', fetchSpy)
  vi.stubGlobal('EventSource', eventSourceSpy)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  fetchSpy.mockClear()
  eventSourceSpy.mockClear()
})

const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms))

describe('DemoApp', () => {
  it('starts with seeded history and is explicit that nothing is real', () => {
    render(<DemoApp />)
    expect(screen.getByText(/Simulated in your browser/)).toBeTruthy()
    const list = within(screen.getByRole('list', { name: 'Reviews' }))
    expect(list.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getByText(/Nothing is posted to GitHub/)).toBeTruthy()
    expect(screen.getByRole('tab', { name: /Findings/ })).toBeTruthy()
  })

  it('can deep-link straight into a live simulated run', () => {
    render(<DemoApp autostart="clean" />)
    expect(screen.getByRole('heading', { level: 2, name: 'Review in progress' })).toBeTruthy()
    expect(screen.getByRole('list', { name: 'Reviews' })).toBeTruthy()
    expect(screen.getByText('Latest activity')).toBeTruthy()
    advance(30_000)
    expect(screen.getByRole('heading', { level: 2, name: 'No issues found' })).toBeTruthy()
    expect(screen.queryByLabelText('Activity timeline')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Focus mode' }))
    expect(screen.queryByRole('list', { name: 'Reviews' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Back to demo reviews' }))
    expect(
      within(screen.getByRole('list', { name: 'Reviews' })).getAllByRole('listitem'),
    ).toHaveLength(4)
  })

  it('runs a simulated review live from queued to a verified finding', () => {
    render(<DemoApp />)
    fireEvent.click(screen.getByRole('button', { name: /Regression/ }))

    // Desktop keeps the grouped inbox visible while the review runs.
    expect(screen.getByRole('list', { name: 'Reviews' })).toBeTruthy()
    expect(screen.getByRole('heading', { level: 2, name: 'Review in progress' })).toBeTruthy()

    advance(9000)
    expect(screen.getByText('Latest activity')).toBeTruthy()
    expect(screen.queryByText('Confirmed')).toBeNull()

    advance(25_000)
    expect(screen.getByRole('heading', { level: 2, name: '1 finding' })).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Diagnostics' }))
    expect(screen.getByRole('heading', { name: /^coverage/i })).toBeTruthy()
    expect(screen.getByText('Unknown account ids now reach callers as null')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Activity' }))
    expect(screen.getAllByText(/2 of 2 groups/).length).toBeGreaterThan(0)
  })

  it('can speed up, pause and cancel', () => {
    render(<DemoApp />)
    fireEvent.click(screen.getByRole('button', { name: /Guarded caller/ }))
    fireEvent.click(screen.getByRole('button', { name: '10×' }))
    fireEvent.click(screen.getByRole('button', { name: /Pause/ }))
    advance(30_000)
    expect(screen.getByRole('heading', { level: 2, name: 'Review in progress' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Resume/ }))
    advance(1000)
    fireEvent.click(screen.getByRole('button', { name: /^Cancel/ }))
    expect(screen.getByRole('heading', { level: 2, name: 'Cancelled' })).toBeTruthy()
  })

  it('shows the paired clean case as a good, quiet result', () => {
    render(<DemoApp />)
    fireEvent.click(screen.getByRole('button', { name: /Guarded caller/ }))
    advance(30_000)
    expect(screen.getByRole('heading', { level: 2, name: 'No issues found' })).toBeTruthy()
  })

  it('shows a provider failure as a failure, never as a clean result', () => {
    render(<DemoApp />)
    fireEvent.click(screen.getByRole('button', { name: /Provider failure/ }))
    advance(40_000)
    expect(screen.getByRole('heading', { level: 2, name: 'The review failed' })).toBeTruthy()
    expect(screen.queryByText('No issues found')).toBeNull()
  })

  it('never touches the network', () => {
    render(<DemoApp />)
    fireEvent.click(screen.getByRole('button', { name: /Regression/ }))
    advance(40_000)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(eventSourceSpy).not.toHaveBeenCalled()
  })
})
