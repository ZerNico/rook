// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import type { Review, Snapshot } from '@rook/core'
import { ReviewListPane, useInboxNavigation } from './review-list-pane'
import { searchString } from '../lib/search'
import { installBrowserStubs, jsonResponse, requestUrl } from '../test/dom'
import { at, makeReview } from '../test/factories'

function reviewFor(id: string, title: string, overrides: Parameters<typeof makeReview>[0] = {}) {
  return makeReview({
    id,
    pr: { ...makeReview().pr, number: Number(id.replaceAll(/\D/g, '')) || 1, title },
    ...overrides,
  })
}

const snapshot: Snapshot = {
  cursor: 1,
  reviews: [
    reviewFor('r1', 'Live change', { phase: 'verifying' }),
    reviewFor('r2', 'Broken run', { phase: 'failed', error: 'Provider timed out' }),
    reviewFor('r3', 'Posted badly', { phase: 'completed', error: 'GitHub rejected the review' }),
    reviewFor('r4', 'Quiet run', { phase: 'cancelled' }),
  ],
  repositories: [],
  providers: [],
}

const when = (seconds: number) => ({ createdAt: at(seconds), updatedAt: at(seconds) })

function TestPane() {
  const { pane } = useInboxNavigation(false)
  return <ReviewListPane {...pane} />
}
let client: QueryClient

function mountPane(
  path: string,
  reviews: Array<Review> | (() => Array<Review>) = snapshot.reviews,
  unlisted: Array<Review> = [],
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      // A run the snapshot no longer carries is still readable by its own id.
      const single = unlisted.find((r) => requestUrl(input) === `/api/reviews/${r.id}`)
      return jsonResponse(
        single ?? { ...snapshot, reviews: typeof reviews === 'function' ? reviews() : reviews },
      )
    }),
  )
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client = qc
  // The pane reads the shell's search params from the '/_app' layout route.
  const root = createRootRoute()
  const shell = createRoute({
    getParentRoute: () => root,
    id: '_app',
    validateSearch: (s: unknown) => {
      const f = searchString(s, 'f')
      return {
        q: searchString(s, 'q'),
        f: f === 'active' || f === 'attention' ? f : undefined,
      }
    },
  })
  const index = createRoute({
    getParentRoute: () => shell,
    path: 'reviews',
    component: TestPane,
  })
  const detail = createRoute({
    getParentRoute: () => shell,
    path: 'reviews/$id',
    component: () => (
      <div>
        <p>Detail open</p>
        <TestPane />
      </div>
    ),
  })
  const router = createRouter({
    routeTree: root.addChildren([shell.addChildren([index, detail])]),
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return router
}

beforeEach(() => installBrowserStubs({ desktop: true }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ReviewListPane', () => {
  it('lists reviews as regular links that carry the search and filter along', async () => {
    mountPane('/reviews?q=run&f=attention')
    const list = await screen.findByRole('list', { name: 'Reviews' })
    const links = within(list).getAllByRole('link')
    expect(links).toHaveLength(1)
    expect(links[0]?.textContent).toContain('Broken run')
    const href = links[0]?.getAttribute('href') ?? ''
    expect(href).toContain('/reviews/r2')
    expect(href).toContain('q=run')
    expect(href).toContain('f=attention')
  })

  it('reads q and f from the URL and writes changes back without a history entry', async () => {
    const router = mountPane('/reviews')
    await screen.findByRole('list', { name: 'Reviews' })

    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' })
    fireEvent.click(await screen.findByRole('option', { hidden: true, name: /^Needs attention/ }))
    await waitFor(() => expect(router.state.location.search).toMatchObject({ f: 'attention' }))
    expect(
      within(screen.getByRole('list', { name: 'Reviews' })).getAllByRole('listitem'),
    ).toHaveLength(2)

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'badly' } })
    await waitFor(() => expect(router.state.location.search).toMatchObject({ q: 'badly' }))
    expect(
      within(screen.getByRole('list', { name: 'Reviews' })).getAllByRole('listitem'),
    ).toHaveLength(1)

    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' })
    fireEvent.click(await screen.findByRole('option', { hidden: true, name: /^All/ }))
    await waitFor(() => expect(router.state.location.search.f).toBeUndefined())
    expect(router.state.location.pathname).toBe('/reviews')
  })

  it('focuses search with /', async () => {
    mountPane('/reviews')
    await screen.findByRole('list', { name: 'Reviews' })
    fireEvent.keyDown(document.body, { key: '/' })
    expect(document.activeElement).toBe(screen.getByRole('searchbox'))
  })

  it('moves focus between rows with J and K on the inbox and does not navigate', async () => {
    const router = mountPane('/reviews')
    const list = await screen.findByRole('list', { name: 'Reviews' })
    const links = within(list).getAllByRole('link')

    fireEvent.keyDown(document.body, { key: 'j' })
    expect(document.activeElement).toBe(links[0])
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'j' })
    expect(document.activeElement).toBe(links[1])
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'j' })
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'j' })
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'j' })
    expect(document.activeElement).toBe(links[3])
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'k' })
    expect(document.activeElement).toBe(links[2])
    expect(router.state.location.pathname).toBe('/reviews')
  })

  it('starts K from the last row', async () => {
    mountPane('/reviews')
    const list = await screen.findByRole('list', { name: 'Reviews' })
    const links = within(list).getAllByRole('link')
    fireEvent.keyDown(document.body, { key: 'k' })
    expect(document.activeElement).toBe(links.at(-1))
  })

  it('steps to the neighbouring review when one is open', async () => {
    const router = mountPane('/reviews/r1?q=&f=attention')
    await screen.findByText('Detail open')
    await screen.findByRole('list', { name: 'Reviews' })
    // Filtered to r2 and r3 (r1 is not among them): J starts at the first match.
    fireEvent.keyDown(document.body, { key: 'j' })
    await waitFor(() => expect(router.state.location.pathname).toBe('/reviews/r2'))
    expect(router.state.location.search).toMatchObject({ f: 'attention' })
    fireEvent.keyDown(document.body, { key: 'j' })
    await waitFor(() => expect(router.state.location.pathname).toBe('/reviews/r3'))
    fireEvent.keyDown(document.body, { key: 'j' })
    expect(router.state.location.pathname).toBe('/reviews/r3')
    fireEvent.keyDown(document.body, { key: 'k' })
    await waitFor(() => expect(router.state.location.pathname).toBe('/reviews/r2'))
  })

  describe('with several runs of one pull request', () => {
    const attempts = [
      reviewFor('r5c', 'Retried change', { phase: 'failed', error: 'Timed out', ...when(300) }),
      reviewFor('r6', 'Neighbouring change', { phase: 'completed', ...when(250) }),
      reviewFor('r5b', 'Retried change', { phase: 'completed', ...when(200) }),
      reviewFor('r5a', 'Retried change', { phase: 'incomplete', ...when(100) }),
    ]

    it('shows one row per pull request that opens the latest run, with the run count for assistive tech only', async () => {
      mountPane('/reviews', attempts)
      const list = await screen.findByRole('list', { name: 'Reviews' })
      const links = within(list).getAllByRole('link')
      expect(links).toHaveLength(2)
      expect(links[0]?.getAttribute('href')).toContain('/reviews/r5c')
      expect(links[1]?.getAttribute('href')).toContain('/reviews/r6')
      // The count is announced, never drawn: it lives in the screen-reader-only block.
      const said = within(links[0]).getByText(/3 runs in review history/)
      expect(said.closest('.sr-only')).not.toBeNull()
      expect(links[1]?.textContent).not.toContain('runs')
      expect(screen.getByRole('status').textContent).toBe('2 reviews shown')
    })

    it('keeps the row free of pass numbers and run counters, and the list free of a footer', async () => {
      mountPane('/reviews', attempts)
      const list = await screen.findByRole('list', { name: 'Reviews' })
      const first = within(list).getAllByRole('link')[0]
      const visible = Array.from(first.querySelectorAll('span, time')).filter(
        (el) => !el.closest('.sr-only') && el.children.length === 0,
      )
      expect(visible.map((el) => el.textContent).join(' | ')).not.toMatch(/Pass|runs/)
      expect(document.querySelector('footer')).toBeNull()
      expect(screen.queryByText('Navigate')).toBeNull()
      // The count stays reachable for assistive technology as a polite status.
      expect(screen.getByRole('status').className).toContain('sr-only')
    })

    it('gives the row a lighter highlight, and adds none, when an older run is open', async () => {
      mountPane('/reviews/r5a', attempts)
      await screen.findByText('Detail open')
      const list = await screen.findByRole('list', { name: 'Reviews' })
      await waitFor(() => expect(within(list).getAllByRole('link')).toHaveLength(2))
      // The row stands for the newest run, so it is not "this page". It holds the open run.
      expect(within(list).queryAllByRole('link', { current: 'page' })).toHaveLength(0)
      const holder = within(list).getAllByRole('link', { current: true })
      expect(holder).toHaveLength(1)
      expect(holder[0]?.getAttribute('href')).toContain('/reviews/r5c')
      expect(holder[0]?.className).toContain('bg-accent-soft/45')
      expect(holder[0]?.className).not.toMatch(/(^|\s)bg-accent-soft(\s|$)/)
      expect(within(holder[0]).getByText(/Another run of this pull request is open/)).toBeTruthy()
      expect(within(list).queryByRole('link', { name: /Incomplete/ })).toBeNull()
    })

    it('opens the newest run from the row that holds an older one', async () => {
      const router = mountPane('/reviews/r5a?q=Retried', attempts)
      await screen.findByText('Detail open')
      const list = await screen.findByRole('list', { name: 'Reviews' })
      const holder = await waitFor(() => within(list).getByRole('link', { current: true }))
      fireEvent.click(holder)
      await waitFor(() => expect(router.state.location.pathname).toBe('/reviews/r5c'))
      expect(router.state.location.search).toMatchObject({ q: 'Retried' })
      // Now the open run is the one the row stands for: the full selected state.
      const selected = await waitFor(() => within(list).getByRole('link', { current: 'page' }))
      expect(selected.getAttribute('href')).toContain('/reviews/r5c')
      expect(selected.className).toMatch(/(^|\s)bg-accent-soft(\s|$)/)
      expect(within(list).queryAllByRole('link', { current: true })).toHaveLength(0)
    })

    it('moves the lighter highlight to the new row when a newer run arrives in a live snapshot', async () => {
      const older = attempts.slice(1)
      let reviews = older
      const router = mountPane('/reviews/r5b', () => reviews)
      await screen.findByText('Detail open')
      const list = await screen.findByRole('list', { name: 'Reviews' })
      await waitFor(() =>
        expect(within(list).getByRole('link', { current: 'page' }).getAttribute('href')).toContain(
          '/reviews/r5b',
        ),
      )
      const fresh = reviewFor('r5d', 'Retried change', { phase: 'investigating', ...when(400) })
      reviews = [fresh, ...older]
      // What the event stream does when a review changes: refetch the snapshot.
      await client.invalidateQueries()
      await waitFor(() =>
        expect(within(list).getByRole('link', { current: true }).getAttribute('href')).toContain(
          '/reviews/r5d',
        ),
      )
      expect(router.state.location.pathname).toBe('/reviews/r5b')
    })

    it('steps from an older run to the neighbouring pull request, in both directions', async () => {
      const router = mountPane('/reviews/r5b', attempts)
      await screen.findByText('Detail open')
      await screen.findByRole('list', { name: 'Reviews' })
      fireEvent.keyDown(document.body, { key: 'j' })
      await waitFor(() => expect(router.state.location.pathname).toBe('/reviews/r6'))
      fireEvent.keyDown(document.body, { key: 'k' })
      await waitFor(() => expect(router.state.location.pathname).toBe('/reviews/r5c'))
      // Already on the first row: K stays put instead of wrapping or reopening an older run.
      fireEvent.keyDown(document.body, { key: 'k' })
      expect(router.state.location.pathname).toBe('/reviews/r5c')
    })

    it('filters and searches by what the row stands for, not by every record', async () => {
      mountPane('/reviews?f=attention', attempts)
      const list = await screen.findByRole('list', { name: 'Reviews' })
      // r5c failed (latest run, needs attention); r5a being incomplete does not add a second row.
      await waitFor(() => expect(within(list).getAllByRole('link')).toHaveLength(1))
      expect(within(list).getByRole('link').getAttribute('href')).toContain('/reviews/r5c')
    })

    it('highlights the row of an older run that the snapshot no longer carries', async () => {
      const dropped = reviewFor('r5z', 'Retried change', { phase: 'incomplete', ...when(10) })
      mountPane('/reviews/r5z', attempts, [dropped])
      await screen.findByText('Detail open')
      const list = await screen.findByRole('list', { name: 'Reviews' })
      await waitFor(() =>
        expect(
          within(list).getAllByRole('link', { current: true })[0]?.getAttribute('href'),
        ).toContain('/reviews/r5c'),
      )
      expect(within(list).getAllByRole('link')).toHaveLength(2)
    })

    it('keeps an older run reachable by direct link when the filter hides its row', async () => {
      const router = mountPane('/reviews/r5a?f=active', attempts)
      await screen.findByText('Detail open')
      const list = await screen.findByRole('list', { name: 'Reviews' }).catch(() => undefined)
      // No active run, so the row is filtered out, but the link still opened the older run.
      expect(list).toBeUndefined()
      expect(router.state.location.pathname).toBe('/reviews/r5a')
    })
  })

  it('shows the empty state when there are no reviews at all', async () => {
    mountPane('/reviews', [])
    expect(await screen.findByText('No reviews yet.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Review a pull request' })).toBeTruthy()
  })
})
