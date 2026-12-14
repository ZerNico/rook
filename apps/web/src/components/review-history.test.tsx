// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useParams,
} from '@tanstack/react-router'
import type { Review } from '@rook/core'
import { ReviewHistory } from './review-history'
import type { ReviewScope } from './review-history'
import { reviewHistory } from '../lib/series'
import { installBrowserStubs } from '../test/dom'
import { at, makeReview } from '../test/factories'

const NOW = Date.parse('2026-12-13T10:30:00Z')
/** `head` is one letter repeated into a 40 character commit, so runs of one revision share it. */
const run = (id: string, seconds: number, head: string, overrides: Partial<Review> = {}) =>
  makeReview({
    id,
    createdAt: at(seconds),
    updatedAt: at(seconds),
    pr: { ...makeReview().pr, headSha: head.repeat(40) },
    ...overrides,
  })

const pass = (n: number, previousId?: string) => ({
  pass: n,
  ...(previousId ? { previousId } : null),
  completedFiles: 1,
  totalFiles: 2,
  reviewedLines: 1,
  priorFindings: 0,
  canContinue: false,
})

// Two revisions: a failed retry and a posted run on the newer push, and a two-pass series before it.
const rows = [
  run('latest', 900, 'b', { phase: 'failed', preview: true, error: 'Provider timed out' }),
  run('posted', 600, 'b', { phase: 'completed', preview: false }),
  run('pass2', 300, 'a', { phase: 'incomplete', series: pass(2, 'pass1') }),
  run('pass1', 100, 'a', { phase: 'incomplete', series: pass(1) }),
]

function Host({
  snapshot,
  scope,
  onScopeChange,
}: {
  snapshot: ReadonlyArray<Review> | undefined
  scope?: ReviewScope
  onScopeChange?: (scope: ReviewScope) => void
}) {
  const id = useParams({ strict: false, select: (p) => String(p.id) })
  const current = (snapshot ?? rows).find((r) => r.id === id) ?? rows[0]
  return (
    <ReviewHistory
      history={reviewHistory(current, snapshot)}
      currentId={id}
      search={{ q: 'cache', f: 'attention' }}
      now={NOW}
      scope={scope}
      onScopeChange={onScopeChange}
    />
  )
}

function mountAt(
  path: string,
  snapshot: ReadonlyArray<Review> | undefined = rows,
  scoped: { scope?: ReviewScope; onScopeChange?: (scope: ReviewScope) => void } = {},
) {
  const root = createRootRoute()
  const detail = createRoute({
    getParentRoute: () => root,
    path: 'reviews/$id',
    component: () => <Host snapshot={snapshot} {...scoped} />,
  })
  const router = createRouter({
    routeTree: root.addChildren([detail]),
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  render(<RouterProvider router={router} />)
  return router
}

beforeEach(() => installBrowserStubs({ desktop: true }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

// jsdom does not run the browser's top layer, so popover content counts as hidden to the
// accessibility queries and never moves focus into it on open. Focus on open and real layout
// are covered in e2e/workspace.spec.ts.
const popover = () => document.querySelector<HTMLElement>('[role="dialog"][popover]')
const linksIn = (dialog: HTMLElement) =>
  Array.from(dialog.querySelectorAll<HTMLAnchorElement>('a[href]'))
const scopeButtons = (dialog: HTMLElement) =>
  Array.from(dialog.querySelectorAll<HTMLButtonElement>('[role="group"] button'))

const sha = (el: HTMLElement | undefined) => el?.querySelector<HTMLElement>('[title]')

async function openPicker() {
  const trigger = await screen.findByRole('button', { name: 'Review history' })
  fireEvent.click(trigger)
  await waitFor(() => expect(popover()).not.toBeNull())
  const dialog = popover()!
  return { trigger, dialog, links: linksIn(dialog) }
}

describe('ReviewHistory', () => {
  it('is a small icon button named Review history, with no count, closed until used', async () => {
    mountAt('/reviews/latest')
    const trigger = await screen.findByRole('button', { name: 'Review history' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.textContent).toBe('')
    expect(trigger.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    expect(trigger.getAttribute('title')).toBe('Review history')
    // 32px visible target, extended to 44px by an invisible overlay for touch.
    expect(trigger.className).toContain('size-8')
    expect(trigger.className).toContain('after:-inset-1.5')
    expect(popover()).toBeNull()
    expect(screen.queryAllByRole('link', { hidden: true })).toHaveLength(0)
  })

  it('titles the popover, so assistive technology announces what it is', async () => {
    mountAt('/reviews/latest')
    const { dialog } = await openPicker()
    const title = document.getElementById(dialog.getAttribute('aria-labelledby') ?? '')
    expect(title?.textContent).toBe('Review history')
    expect(dialog.querySelector('ul')?.getAttribute('aria-label')).toBe(
      'Revisions of this pull request',
    )
  })

  it('groups runs by head commit, newest revision first, with the full SHA one hover away', async () => {
    mountAt('/reviews/latest')
    const { dialog } = await openPicker()
    const revisions = Array.from(dialog.querySelectorAll<HTMLElement>('[data-revision]'))
    expect(revisions.map((r) => r.dataset.revision)).toEqual(['b'.repeat(40), 'a'.repeat(40)])
    const [newer, older] = revisions
    expect(sha(newer)?.textContent).toBe('bbbbbbb')
    expect(sha(newer)?.getAttribute('title')).toBe('b'.repeat(40))
    expect(sha(older)?.textContent).toBe('aaaaaaa')
    expect(newer?.textContent).toContain('2 runs')
    expect(older?.textContent).toContain('2 runs')
    expect(newer?.querySelector('ul')?.getAttribute('aria-label')).toBe('Runs of revision bbbbbbb')
  })

  it('nests the earlier pass under its series and keeps one link for every record', async () => {
    mountAt('/reviews/latest')
    const { dialog, links } = await openPicker()
    expect(links.map((l) => l.getAttribute('href'))).toEqual([
      expect.stringContaining('/reviews/latest'),
      expect.stringContaining('/reviews/posted'),
      expect.stringContaining('/reviews/pass2'),
      expect.stringContaining('/reviews/pass1'),
    ])
    const second = dialog.querySelector('[data-history-id="pass2"]')!
    const nested = second.querySelector('ul[aria-label="Earlier passes of this series"]')!
    expect(nested.querySelector('[data-history-id="pass1"]')).not.toBeNull()
    // Standalone runs of a revision stay side by side; only passes nest.
    expect(dialog.querySelector('[data-history-id="posted"] ul')).toBeNull()
    expect(dialog.querySelectorAll('[data-history-id]')).toHaveLength(4)
  })

  it('shows phase, time, privacy, the error and the latest marker on each record', async () => {
    mountAt('/reviews/latest')
    const { links } = await openPicker()
    const [failed, posted, second, first] = links
    expect(failed?.textContent).toContain('Failed')
    expect(failed?.textContent).toContain('Private')
    expect(failed?.textContent).toContain('Latest')
    expect(failed?.textContent).toContain('Provider timed out')
    expect(failed?.textContent).toContain('15m ago')
    expect(posted?.textContent).toContain('Completed')
    expect(posted?.textContent).toContain('Posted')
    expect(posted?.textContent).not.toContain('Private')
    expect(posted?.textContent).not.toContain('Latest')
    expect(second?.textContent).toContain('Incomplete · Pass 2')
    expect(second?.textContent).toContain('1 of 2 files')
    expect(first?.textContent).toContain('Incomplete · Pass 1')
    expect(first?.querySelector('time')?.getAttribute('title')).toMatch(/^Started /)
    // The error is whole in its title when the line truncates it.
    expect(failed?.querySelector('[title="Provider timed out"]')).not.toBeNull()
  })

  it('reaches a failed older retry and a publication failure by direct link too', async () => {
    const all = [
      ...rows,
      run('retry', 800, 'b', { phase: 'failed', error: 'Out of quota' }),
      run('check', 700, 'b', { phase: 'completed', preview: false, error: 'GitHub said no' }),
    ]
    mountAt('/reviews/latest', all)
    const { links } = await openPicker()
    expect(links).toHaveLength(6)
    const retry = links.find((l) => l.getAttribute('href')?.includes('/reviews/retry'))
    expect(retry?.textContent).toContain('Out of quota')
    const check = links.find((l) => l.getAttribute('href')?.includes('/reviews/check'))
    expect(check?.textContent).toContain('Check publication')
    expect(check?.textContent).toContain('GitHub said no')
  })

  it('marks the open run as current, even a nested pass, and says opening a run starts nothing', async () => {
    mountAt('/reviews/pass1')
    const { dialog, links } = await openPicker()
    const current = links.filter((l) => l.getAttribute('aria-current') === 'page')
    expect(current).toHaveLength(1)
    expect(current[0]?.getAttribute('href')).toContain('/reviews/pass1')
    expect(current[0]?.textContent).toContain('Currently open')
    expect(current[0]?.closest('ul')?.getAttribute('aria-label')).toBe(
      'Earlier passes of this series',
    )
    expect(dialog.textContent).toContain('Opening one doesn’t start or change anything.')
  })

  it('opens an older run through a real link that keeps the inbox search and filter', async () => {
    const router = mountAt('/reviews/latest')
    const { links } = await openPicker()
    const link = links.find((l) => l.textContent?.includes('Incomplete · Pass 1'))!
    expect(link.getAttribute('href')).toContain('q=cache')
    expect(link.getAttribute('href')).toContain('f=attention')
    fireEvent.click(link)
    await waitFor(() => expect(router.state.location.pathname).toBe('/reviews/pass1'))
    expect(router.state.location.search).toMatchObject({ q: 'cache', f: 'attention' })
    await waitFor(() => expect(popover()).toBeNull())
    // The picker is still there, now on the older run, and still reaches the latest one.
    const again = await openPicker()
    expect(
      again.links.find((l) => l.getAttribute('aria-current') === 'page')?.textContent,
    ).toContain('Pass 1')
    expect(again.links).toHaveLength(4)
  })

  it('moves between runs, nested passes included, with the arrow keys, Home and End, and closes on Escape', async () => {
    mountAt('/reviews/latest')
    const { trigger, links } = await openPicker()
    // jsdom cannot focus inside a popover, so record which link each key asks to focus.
    const focused: Array<number> = []
    links.forEach((link, i) => vi.spyOn(link, 'focus').mockImplementation(() => focused.push(i)))
    const press = (from: number, key: string) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      links[from]?.dispatchEvent(event)
      return event.defaultPrevented
    }
    expect(press(0, 'ArrowDown')).toBe(true)
    expect(press(1, 'End')).toBe(true)
    expect(press(3, 'ArrowDown')).toBe(true)
    expect(press(3, 'ArrowUp')).toBe(true)
    expect(press(2, 'Home')).toBe(true)
    expect(press(0, 'ArrowUp')).toBe(true)
    expect(focused).toEqual([1, 3, 3, 2, 0, 0])
    // Other keys, and Tab in particular, keep their normal behaviour.
    expect(press(1, 'Tab')).toBe(false)
    expect(press(1, 'Enter')).toBe(false)
    fireEvent.keyDown(links[0] ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(popover()).toBeNull())
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('does not render for a pull request with one run and no scope to choose', async () => {
    mountAt('/reviews/latest', [rows[0]])
    await waitFor(() => expect(document.body.textContent).toBe(''))
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('does not claim older runs are gone when the snapshot may be cut off', async () => {
    const orphan = run('orphan', 50, 'c', { series: pass(3, 'missing') })
    mountAt('/reviews/orphan', [orphan, rows[0]])
    const { dialog } = await openPicker()
    expect(dialog.textContent).toContain('Older runs of this pull request may not be included.')
    expect(dialog.textContent).not.toMatch(/deleted|removed|expired/i)
  })

  it('leaves out the cut-off note when every run is accounted for', async () => {
    mountAt('/reviews/latest')
    const { dialog } = await openPicker()
    expect(dialog.textContent).not.toContain('Older runs')
  })

  describe('review scope', () => {
    it('has no scope control unless the page supplies one', async () => {
      mountAt('/reviews/latest')
      const { dialog } = await openPicker()
      expect(dialog.querySelector('[role="group"]')).toBeNull()
      expect(dialog.textContent).not.toContain('Whole review')
    })

    it('offers Whole review and This pass as a labelled group with pressed state', async () => {
      mountAt('/reviews/pass2', rows, { scope: 'pass', onScopeChange: vi.fn() })
      const { dialog } = await openPicker()
      const group = dialog.querySelector('[role="group"]')
      expect(group?.getAttribute('aria-label')).toBe('Review scope')
      const buttons = scopeButtons(dialog)
      expect(buttons.map((b) => b.textContent)).toEqual(['Whole review', 'This pass'])
      expect(buttons.map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'true'])
      expect(buttons.every((b) => b.getAttribute('type') === 'button')).toBe(true)
      // The scope sits above the runs, and the runs are still all there.
      expect(group?.compareDocumentPosition(dialog.querySelector('ul')!)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      )
      expect(linksIn(dialog)).toHaveLength(4)
    })

    it('applies the chosen scope and closes the popover', async () => {
      const onScopeChange = vi.fn()
      mountAt('/reviews/pass2', rows, { scope: 'pass', onScopeChange })
      const { trigger, dialog } = await openPicker()
      fireEvent.click(scopeButtons(dialog)[0])
      expect(onScopeChange).toHaveBeenCalledTimes(1)
      expect(onScopeChange).toHaveBeenCalledWith('whole')
      await waitFor(() => expect(popover()).toBeNull())
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
    })

    it('shows neither side as pressed until the page says which scope is active', async () => {
      mountAt('/reviews/pass2', rows, { onScopeChange: vi.fn() })
      const { dialog } = await openPicker()
      expect(scopeButtons(dialog).map((b) => b.getAttribute('aria-pressed'))).toEqual([
        'false',
        'false',
      ])
    })

    it('still opens, with the scope and the one run, when only one record is loaded', async () => {
      const onScopeChange = vi.fn()
      mountAt('/reviews/latest', [rows[0]], { scope: 'whole', onScopeChange })
      const { dialog, links } = await openPicker()
      expect(scopeButtons(dialog).map((b) => b.getAttribute('aria-pressed'))).toEqual([
        'true',
        'false',
      ])
      expect(links).toHaveLength(1)
      expect(links[0]?.getAttribute('aria-current')).toBe('page')
      expect(dialog.textContent).toContain('1 run of this pull request.')
      fireEvent.click(scopeButtons(dialog)[1])
      expect(onScopeChange).toHaveBeenCalledWith('pass')
      await waitFor(() => expect(popover()).toBeNull())
    })

    it('does not close the popover when a run is opened with a modified click', async () => {
      mountAt('/reviews/latest', rows, { scope: 'whole', onScopeChange: vi.fn() })
      const { links } = await openPicker()
      fireEvent.click(links[2], { ctrlKey: true })
      expect(popover()).not.toBeNull()
    })
  })
})
