// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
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

const budget = (status: NonNullable<Review['autoContinue']>['status'] = 'active') => ({
  maxTotalTokens: 400_000,
  usedTokens: 90_000,
  status,
})
const series = (pass: number, over: Partial<NonNullable<Review['series']>> = {}) => ({
  pass,
  completedFiles: 3,
  totalFiles: 9,
  reviewedLines: 100,
  priorFindings: 0,
  canContinue: false,
  ...over,
})

let store: Record<string, Review>
let stamp = 0

function put(review: Review) {
  stamp += 1
  store[review.id] = {
    ...review,
    updatedAt: new Date(Date.UTC(2026, 11, 13, 10, 0, stamp)).toISOString(),
  }
}

function boot(path: string) {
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
  const router = createAppRouter(qc, createMemoryHistory({ initialEntries: [path] }))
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

const running = (over: Partial<Review> = {}) =>
  makeReview({
    id: 'p1',
    phase: 'investigating',
    series: series(1),
    autoContinue: budget(),
    ...over,
  })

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

describe('following an automatic hand-over', () => {
  it('moves a reader who is watching the running pass to the pass Rook queued', async () => {
    put(running())
    put(
      makeReview({
        id: 'p2',
        phase: 'queued',
        series: series(2, { previousId: 'p1' }),
        autoContinue: budget(),
      }),
    )
    const router = boot('/reviews/p1?q=cache')
    const emit = await stream()
    await screen.findByRole('heading', { level: 1, name: 'Add widget cache' })
    expect(router.state.location.pathname).toBe('/reviews/p1')

    put(
      running({
        phase: 'incomplete',
        series: series(1, { nextId: 'p2', canContinue: true }),
        result: {
          summary: 's',
          walkthrough: [],
          findings: [],
          rejected: [],
          skipped: [],
          complete: false,
          usage: { inputTokens: 1, outputTokens: 1, toolCalls: 1 },
        },
      }),
    )
    emit('p1')
    await waitFor(() => expect(router.state.location.pathname).toBe('/reviews/p2'), {
      timeout: 3000,
    })
    expect(router.state.location.search).toMatchObject({ q: 'cache' })
  })

  it('does not redirect someone opening an earlier pass from history or a back link', async () => {
    put(
      running({
        phase: 'incomplete',
        series: series(1, { nextId: 'p2', canContinue: true }),
      }),
    )
    put(
      makeReview({
        id: 'p2',
        phase: 'investigating',
        series: series(2, { previousId: 'p1' }),
        autoContinue: budget(),
      }),
    )
    const router = boot('/reviews/p1')
    await screen.findByRole('heading', { level: 1, name: 'Add widget cache' })
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 400)
    })
    expect(router.state.location.pathname).toBe('/reviews/p1')
    expect(screen.getByRole('link', { name: /Next pass/ })).toBeTruthy()
  })

  it('stays put when the pass ends without Rook queueing one (budget reached)', async () => {
    put(running())
    const router = boot('/reviews/p1')
    const emit = await stream()
    await screen.findByRole('heading', { level: 1, name: 'Add widget cache' })

    put(running({ phase: 'incomplete', autoContinue: budget('limit') }))
    emit('p1')
    await waitFor(() =>
      expect(
        screen
          .getByRole('region', { name: 'Automatic continuation' })
          .getAttribute('data-auto-continue'),
      ).toBe('limit'),
    )
    expect(router.state.location.pathname).toBe('/reviews/p1')
  })

  it('does not follow a next pass that was not queued by an active budget', async () => {
    put(running())
    put(makeReview({ id: 'p2', phase: 'investigating', series: series(2, { previousId: 'p1' }) }))
    const router = boot('/reviews/p1')
    const emit = await stream()
    await screen.findByRole('heading', { level: 1, name: 'Add widget cache' })

    // Continued by hand elsewhere: the budget is no longer running.
    put(
      running({
        phase: 'incomplete',
        series: series(1, { nextId: 'p2', canContinue: true }),
        autoContinue: budget('stopped'),
      }),
    )
    emit('p1')
    await waitFor(() =>
      expect(
        screen
          .getByRole('region', { name: 'Automatic continuation' })
          .getAttribute('data-auto-continue'),
      ).toBe('stopped'),
    )
    expect(router.state.location.pathname).toBe('/reviews/p1')
  })

  it('keeps cancel on the running pass', async () => {
    put(running())
    boot('/reviews/p1')
    await screen.findByRole('heading', { level: 1, name: 'Add widget cache' })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(false)
  })
})
