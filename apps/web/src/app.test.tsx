// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { Schema } from 'effect'
import type { Snapshot, Status } from '@rook/core'
import { createAppRouter } from './router'
import { keys } from './lib/queries'
import { setUnauthorizedHandler } from './lib/api'
import {
  FakeEventSource,
  installBrowserStubs,
  jsonResponse,
  requestBody,
  requestUrl,
} from './test/dom'
import { act, makeReview } from './test/factories'

type Handler = (init: RequestInit | undefined, url: string) => Response | Promise<Response>

function stubFetch(routes: Record<string, Handler>) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = []
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input)
    const method = init?.method ?? 'GET'
    calls.push({ method, url, body: requestBody(init, Schema.Unknown) })
    const handler = routes[`${method} ${url.split('?')[0]}`]
    if (!handler) {
      return jsonResponse({ error: `unmocked ${method} ${url}` }, 500)
    }
    return handler(init, url)
  })
  vi.stubGlobal('fetch', fn)
  return { calls, fn }
}

function renderApp(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  const router = createAppRouter(qc, createMemoryHistory({ initialEntries: [path] }))
  render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return { qc, router }
}

const anonymous: Status = { auth: 'anonymous', mode: 'local' }
const authed: Status = {
  auth: 'authenticated',
  mode: 'local',
  username: 'operator',
  github: { appId: '123', slug: 'rook-test' },
}

function snapshot(phase: 'investigating' | 'completed' = 'investigating', cursor = 7): Snapshot {
  return {
    cursor,
    reviews: [
      makeReview({
        id: 'r1',
        phase,
        updatedAt: phase === 'completed' ? '2026-12-13T10:05:00.000Z' : '2026-12-13T10:01:00.000Z',
        activity: phase === 'completed' ? [] : [act(1, 1, 'investigating', 'Reading src/cache.ts')],
        result:
          phase === 'completed'
            ? {
                summary: 'ok',
                walkthrough: [],
                findings: [],
                rejected: [],
                skipped: [],
                complete: true,
                usage: { inputTokens: 1, outputTokens: 1, toolCalls: 1 },
              }
            : undefined,
      }),
    ],
    repositories: [
      { id: 'repo1', fullName: 'acme/widgets', installationId: 1, enabled: false, publish: false },
    ],
    providers: [
      { id: 'p1', name: 'Main', baseUrl: 'https://llm.example.com/v1', model: 'm', hasKey: true },
    ],
  }
}

beforeEach(() => {
  installBrowserStubs({ desktop: true })
  FakeEventSource.instances = []
  vi.stubGlobal('EventSource', FakeEventSource)
})
afterEach(() => {
  cleanup()
  setUnauthorizedHandler(undefined)
  vi.unstubAllGlobals()
})

describe('authentication flow', () => {
  it('sends anonymous visitors to sign-in and never stores the password', async () => {
    let status: Status = anonymous
    const { calls } = stubFetch({
      'GET /api/status': () => jsonResponse(status),
      'POST /api/login': () => {
        status = authed
        return jsonResponse(status)
      },
      'GET /api/snapshot': () => jsonResponse(snapshot()),
    })
    renderApp('/')

    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy()
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Sign in' })
    expect(submit.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'operator' } })
    const password = screen.getByLabelText<HTMLInputElement>('Password')
    expect(password.type).toBe('password')
    expect(password.autocomplete).toBe('current-password')
    fireEvent.change(password, { target: { value: 'hunter2-hunter2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    // Lands in the app with the list loaded from the snapshot.
    expect((await screen.findAllByText('Add widget cache')).length).toBeGreaterThan(0)
    const login = calls.find((c) => c.url === '/api/login')
    expect(login?.method).toBe('POST')
    expect(login?.body).toEqual({ username: 'operator', password: 'hunter2-hunter2' })
    expect(window.localStorage.getItem('rook:password')).toBeNull()
    expect(JSON.stringify(window.localStorage)).not.toContain('hunter2')
    expect(JSON.stringify(window.sessionStorage)).not.toContain('hunter2')
  })

  it('shows the server error when sign-in is rejected', async () => {
    stubFetch({
      'GET /api/status': () => jsonResponse(anonymous),
      'POST /api/login': () => jsonResponse({ error: 'Invalid username or password' }, 401),
    })
    renderApp('/login')
    fireEvent.change(await screen.findByLabelText('Username'), { target: { value: 'x' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'y' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByText('Invalid username or password')).toBeTruthy()
  })

  it('clears private queries on expiry and returns to the exact review after sign-in', async () => {
    let expired = false
    stubFetch({
      'GET /api/status': () => jsonResponse(expired ? anonymous : authed),
      'GET /api/snapshot': () =>
        expired ? jsonResponse({ error: 'Session expired' }, 401) : jsonResponse(snapshot()),
      'GET /api/reviews/r1': () => jsonResponse(makeReview({ id: 'r1' })),
      'POST /api/login': () => {
        expired = false
        return jsonResponse(authed)
      },
    })
    const { qc, router } = renderApp('/reviews/r1?tab=diff')
    await screen.findByRole('tab', { name: /Diff/ })
    const redirects: Array<string> = []
    const unsubscribe = router.subscribe('onBeforeNavigate', (event) => {
      if (event.toLocation.pathname === '/login') {
        redirects.push(event.toLocation.href)
      }
    })
    expired = true
    await qc.invalidateQueries({ queryKey: keys.snapshot })
    await screen.findByRole('heading', { name: 'Sign in' })
    unsubscribe()
    expect(redirects).toHaveLength(1)
    expect(router.state.location.search).toMatchObject({ redirect: '/reviews/r1?tab=diff' })
    expect(
      qc
        .getQueryCache()
        .getAll()
        .map((q) => q.queryKey),
    ).toEqual([keys.status])
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'operator' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'sample-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(router.state.location.href).toBe('/reviews/r1?tab=diff'))
    expect((await screen.findByRole('tab', { name: /Diff/ })).getAttribute('aria-selected')).toBe(
      'true',
    )
  })
  it('clears the workspace and opens plain login on explicit sign-out', async () => {
    stubFetch({
      'GET /api/status': () => jsonResponse(authed),
      'GET /api/snapshot': () => jsonResponse(snapshot()),
      'POST /api/logout': () => jsonResponse(anonymous),
    })
    const { qc, router } = renderApp('/settings?section=account')
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
    await screen.findByRole('heading', { name: 'Sign in' })
    expect(router.state.location.href).toBe('/login')
    expect(qc.getQueryData(keys.snapshot)).toBeUndefined()
  })

  it('walks a fresh install through one-time setup', async () => {
    let status: Status = { auth: 'setup', mode: 'local' }
    const { calls } = stubFetch({
      'GET /api/status': () => jsonResponse(status),
      'POST /api/setup': () => {
        status = authed
        return jsonResponse(status)
      },
      'GET /api/snapshot': () => jsonResponse(snapshot()),
    })
    const { router } = renderApp('/reviews')
    expect(await screen.findByRole('heading', { name: 'Set up Rook' })).toBeTruthy()

    fireEvent.change(screen.getByLabelText('Setup token'), { target: { value: 'tok-123' } })
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'operator' } })
    fireEvent.change(screen.getByLabelText('Password'), {
      target: { value: 'correct horse battery' },
    })
    fireEvent.change(screen.getByLabelText('Confirm password'), {
      target: { value: 'correct horse batterx' },
    })
    expect(screen.getByText('Passwords do not match.')).toBeTruthy()
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Create administrator' }).disabled,
    ).toBe(true)

    fireEvent.change(screen.getByLabelText('Confirm password'), {
      target: { value: 'correct horse battery' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create administrator' }))
    await waitFor(() => expect(calls.some((c) => c.url === '/api/setup')).toBe(true))
    expect(calls.find((c) => c.url === '/api/setup')?.body).toEqual({
      token: 'tok-123',
      username: 'operator',
      password: 'correct horse battery',
    })
    // A fresh administrator lands in the setup wizard.
    expect(await screen.findByRole('list', { name: 'Setup steps' })).toBeTruthy()
    expect(router.state.location.pathname).toBe('/welcome')
  })

  it('does not offer a password form behind a trusted proxy', async () => {
    stubFetch({
      'GET /api/status': () =>
        jsonResponse({ auth: 'anonymous', mode: 'trusted-proxy' } satisfies Status),
    })
    renderApp('/login')
    expect(await screen.findByText('Sign in through your proxy')).toBeTruthy()
    expect(screen.queryByLabelText('Password')).toBeNull()
  })
})

describe('live updates', () => {
  it('opens one event stream from the snapshot cursor and converges when an event arrives', async () => {
    let phase: 'investigating' | 'completed' = 'investigating'
    const { calls } = stubFetch({
      'GET /api/status': () => jsonResponse(authed),
      'GET /api/snapshot': () => jsonResponse(snapshot(phase, phase === 'completed' ? 9 : 7)),
    })
    renderApp('/reviews')

    expect(await screen.findAllByText('Reading src/cache.ts')).toBeTruthy()
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    expect(FakeEventSource.instances[0]?.url).toBe('/api/events?after=7')
    FakeEventSource.instances[0].open()

    phase = 'completed'
    const before = calls.filter((c) => c.url === '/api/snapshot').length
    FakeEventSource.instances[0].emit(8, { type: 'review', id: 'r1' })
    await waitFor(() => expect(screen.getByText('No findings')).toBeTruthy(), { timeout: 3000 })
    expect(calls.filter((c) => c.url === '/api/snapshot').length).toBeGreaterThan(before)
    // Still a single connection after navigation-free updates.
    expect(FakeEventSource.instances).toHaveLength(1)
  })

  it('shows reconnecting without marking the running review failed', async () => {
    stubFetch({
      'GET /api/status': () => jsonResponse(authed),
      'GET /api/snapshot': () => jsonResponse(snapshot()),
    })
    renderApp('/reviews')
    await screen.findAllByText('Reading src/cache.ts')
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    const es = FakeEventSource.instances[0]
    es.open()
    es.readyState = 0
    es.onerror?.()
    expect(await screen.findByText(/Reconnecting…/)).toBeTruthy()
    expect(screen.queryByText('Failed')).toBeNull()
    expect(screen.getAllByText('Reading src/cache.ts')[0]).toBeTruthy()
  })
})

describe('review detail route', () => {
  it('loads a review by id with the typed tab from the URL', async () => {
    const review = makeReview({ id: 'r1', phase: 'failed', error: 'Provider timed out' })
    stubFetch({
      'GET /api/status': () => jsonResponse(authed),
      'GET /api/snapshot': () => jsonResponse(snapshot()),
      'GET /api/reviews/r1': () => jsonResponse(review),
    })
    renderApp('/reviews/r1?tab=findings')
    expect(await screen.findByRole('heading', { level: 1, name: 'Add widget cache' })).toBeTruthy()
    expect(await screen.findByRole('heading', { level: 2, name: 'The review failed' })).toBeTruthy()
  })

  it('explains a missing review instead of spinning', async () => {
    stubFetch({
      'GET /api/status': () => jsonResponse(authed),
      'GET /api/snapshot': () => jsonResponse(snapshot()),
      'GET /api/reviews/nope': () => jsonResponse({ error: 'Review not found' }, 404),
    })
    renderApp('/reviews/nope')
    expect(await screen.findByText('Review not found')).toBeTruthy()
  })
})

describe('empty inbox', () => {
  it.each([false, true])(
    'needs no first review once connected (automatic: %s)',
    async (enabled) => {
      const data = snapshot()
      const { calls } = stubFetch({
        'GET /api/status': () => jsonResponse(authed),
        'GET /api/snapshot': () =>
          jsonResponse({
            ...data,
            reviews: [],
            repositories: data.repositories.map((repo) => ({ ...repo, enabled })),
          }),
      })
      renderApp('/reviews')
      const name = enabled ? 'Manage repositories' : 'Set up automatic reviews'
      const link = await screen.findByRole('link', { name })
      expect(link.getAttribute('href')).toBe('/repositories')
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.queryByText('Review a pull request')).toBeNull()
      expect(Boolean(screen.queryByText(/Automatic reviews are on for 1 repository/))).toBe(enabled)
      expect(calls.every((call) => call.method === 'GET')).toBe(true)
    },
  )
})
