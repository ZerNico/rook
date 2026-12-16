// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import type { Review, Snapshot, Status } from '@rook/core'
import { createAppRouter } from './router'
import { FakeEventSource, installBrowserStubs, jsonResponse, requestUrl } from './test/dom'
import { makeReview } from './test/factories'

const authed: Status = {
  auth: 'authenticated',
  mode: 'local',
  username: 'operator',
  github: { appId: '1', slug: 'rook-test' },
}

let store: Record<string, Review>
let stamp = 0

function put(review: Review) {
  stamp += 1
  store[review.id] = {
    ...review,
    updatedAt: new Date(Date.UTC(2026, 11, 13, 10, 0, stamp)).toISOString(),
  }
}

function boot(entries: Array<string>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = requestUrl(input).split('?')[0]
      if (url === '/api/status') {
        return jsonResponse(authed)
      }
      if (url === '/api/snapshot') {
        const snapshot: Snapshot = {
          cursor: 1,
          reviews: Object.values(store),
          repositories: [],
          providers: [],
        }
        return jsonResponse(snapshot)
      }
      const id = /^\/api\/reviews\/([^/]+)$/.exec(url)?.[1]
      const review = id ? store[id] : undefined
      return review ? jsonResponse(review) : jsonResponse({ error: `unmocked ${url}` }, 404)
    }),
  )
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  const router = createAppRouter(qc, createMemoryHistory({ initialEntries: entries }))
  render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return router
}

async function stream() {
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
  const source = FakeEventSource.instances[0]
  source.open()
  return (id: string) => source.emit(++stamp + 100, { type: 'review', id })
}

const pr = (sha: string) => ({ ...makeReview().pr, headSha: sha.repeat(40) })
const result = {
  summary: 's',
  walkthrough: [],
  findings: [],
  rejected: [],
  skipped: [],
  complete: true,
  usage: { inputTokens: 1, outputTokens: 1, toolCalls: 1 },
}
const older = (over: Partial<Review> = {}) =>
  makeReview({
    id: 'old',
    phase: 'completed',
    pr: pr('a'),
    result,
    createdAt: '2026-12-13T10:00:00.000Z',
    ...over,
  })
const newer = (over: Partial<Review> = {}) =>
  makeReview({
    id: 'new',
    phase: 'investigating',
    pr: pr('b'),
    createdAt: '2026-12-13T10:05:00.000Z',
    ...over,
  })

const settle = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 400)
  })

const notice = () => document.querySelector<HTMLElement>('[data-newer-review]')

beforeEach(() => {
  installBrowserStubs({ desktop: true, wide: true })
  FakeEventSource.instances = []
  vi.stubGlobal('EventSource', FakeEventSource)
  store = {}
  stamp = 0
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('a finished run with a newer review of its pull request', () => {
  it('stays on the finished run, says a newer review started and opens it on request', async () => {
    put(older())
    put(newer())
    const router = boot(['/reviews/old?tab=diff&q=widget'])
    await screen.findByRole('heading', { level: 1, name: 'Add widget cache' })
    await waitFor(() => expect(notice()).not.toBeNull())
    expect(notice()?.textContent).toContain('Rook started a newer review for the push at bbbbbbb.')
    // Announced politely from a live region that was there before the line appeared.
    expect(notice()?.parentElement?.getAttribute('role')).toBe('status')
    expect(notice()?.parentElement?.getAttribute('aria-live')).toBe('polite')
    await settle()
    expect(router.state.location.pathname).toBe('/reviews/old')

    const open = within(notice()!).getByRole('link', { name: /Open it/ })
    expect(open.getAttribute('href')).toContain('/reviews/new')
    fireEvent.click(open)
    await waitFor(() => expect(router.state.location.pathname).toBe('/reviews/new'))
    expect(router.state.location.search).toMatchObject({ tab: 'diff', q: 'widget' })
    await waitFor(() => expect(notice()).toBeNull())
  })

  it('words it as a newer review when the newer run has finished too', async () => {
    put(older({ phase: 'failed', error: 'Provider timed out', result: undefined }))
    put(newer({ phase: 'completed', result }))
    boot(['/reviews/old'])
    await waitFor(() =>
      expect(notice()?.textContent).toContain('There is a newer review for the push at bbbbbbb.'),
    )
  })

  it('shows the line when the newer run arrives live, and still does not switch', async () => {
    put(older({ phase: 'incomplete' }))
    const router = boot(['/reviews/old'])
    const emit = await stream()
    await screen.findByRole('heading', { level: 1, name: 'Add widget cache' })
    await settle()
    expect(notice()).toBeNull()
    // The live region is in place before anything is said in it.
    expect(document.querySelector('[role="status"][aria-live="polite"]')).not.toBeNull()

    put(newer({ phase: 'queued' }))
    emit('new')
    await waitFor(() => expect(notice()?.textContent).toContain('started a newer review'), {
      timeout: 3000,
    })
    await settle()
    expect(router.state.location.pathname).toBe('/reviews/old')
  })

  it('does not switch away from a run that was opened already superseded', async () => {
    put(older({ phase: 'superseded', result: undefined }))
    put(newer())
    const router = boot(['/reviews/old'])
    await waitFor(() => expect(notice()).not.toBeNull())
    await settle()
    expect(router.state.location.pathname).toBe('/reviews/old')
  })

  it('says nothing about the next pass of the same series', async () => {
    const series = { completedFiles: 1, totalFiles: 2, reviewedLines: 1, priorFindings: 0 }
    put(
      older({
        phase: 'incomplete',
        series: { ...series, pass: 1, nextId: 'new', canContinue: false },
      }),
    )
    put(
      newer({
        pr: pr('a'),
        series: { ...series, pass: 2, previousId: 'old', canContinue: false },
      }),
    )
    boot(['/reviews/old'])
    await screen.findByRole('heading', { level: 1, name: 'Add widget cache' })
    await settle()
    expect(notice()).toBeNull()
  })
})

describe('a running run that a new push replaces', () => {
  it('moves the watcher to the newest run with a history replace and keeps the tab', async () => {
    put(older({ phase: 'investigating', result: undefined }))
    const router = boot(['/reviews', '/reviews/old?tab=activity&q=widget'])
    const emit = await stream()
    await screen.findByRole('heading', { level: 1, name: 'Add widget cache' })
    expect(router.state.location.pathname).toBe('/reviews/old')

    // The newer run is filed first, and the old run is marked superseded in the same burst.
    put(newer({ phase: 'queued' }))
    put(older({ phase: 'superseded', result: undefined }))
    emit('new')
    emit('old')
    await waitFor(() => expect(router.state.location.pathname).toBe('/reviews/new'), {
      timeout: 3000,
    })
    expect(router.state.location.search).toMatchObject({ tab: 'activity', q: 'widget' })
    expect(notice()).toBeNull()

    // Back skips the stopped run.
    router.history.back()
    await waitFor(() => expect(router.state.location.pathname).toBe('/reviews'))
  })

  it('waits for the newer run to reach the snapshot before switching', async () => {
    put(older({ phase: 'preparing', result: undefined }))
    const router = boot(['/reviews/old'])
    const emit = await stream()
    await screen.findByRole('heading', { level: 1, name: 'Add widget cache' })

    put(older({ phase: 'superseded', result: undefined }))
    emit('old')
    await waitFor(() => expect(screen.getAllByText('Superseded').length).toBeGreaterThan(0), {
      timeout: 3000,
    })
    expect(router.state.location.pathname).toBe('/reviews/old')

    put(newer())
    emit('new')
    await waitFor(() => expect(router.state.location.pathname).toBe('/reviews/new'), {
      timeout: 3000,
    })
  })

  it('does not switch away from a watched run that finished on its own', async () => {
    put(older({ phase: 'verifying', result: undefined }))
    const router = boot(['/reviews/old'])
    const emit = await stream()
    await screen.findByRole('heading', { level: 1, name: 'Add widget cache' })

    put(newer({ phase: 'queued' }))
    put(older({ phase: 'completed' }))
    emit('new')
    emit('old')
    await waitFor(() => expect(notice()?.textContent).toContain('started a newer review'), {
      timeout: 3000,
    })
    await settle()
    expect(router.state.location.pathname).toBe('/reviews/old')
  })
})
