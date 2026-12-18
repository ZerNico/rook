// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import type { RouterHistory } from '@tanstack/react-router'
import { Schema } from 'effect'
import { FinishRegistration, StartRegistration } from '@rook/api'
import { RepositoryDefaults } from '@rook/core/schemas'
import type { Repository, RepositoryDefaults as Defaults, Snapshot, Status } from '@rook/core'
import { createAppRouter } from '../router'
import {
  FakeEventSource,
  installBrowserStubs,
  jsonResponse,
  requestBody,
  requestUrl,
} from '../test/dom'

type Host = NonNullable<Status['host']>

const status = (host?: Partial<Host> | null): Status => ({
  auth: 'authenticated',
  mode: 'local',
  username: 'operator',
  ...(host === null
    ? null
    : {
        host: {
          provider: 'github',
          origin: 'https://github.com',
          account: '4242',
          slug: 'rook-app',
          ...host,
        },
      }),
})

interface World {
  status: Status
  repositories: Array<Repository>
  defaults: Defaults
  calls: Array<{ method: string; url: string; body?: unknown }>
  webhookError?: string
}

function mount(path: string, world: Partial<World> = {}) {
  const state: World = {
    status: status(),
    repositories: [],
    defaults: { mode: 'manual', summary: 'description' },
    calls: [],
    ...world,
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input)
      const method = init?.method ?? 'GET'
      if (url === '/api/status') {
        return jsonResponse(state.status)
      }
      if (url.startsWith('/api/snapshot')) {
        const snapshot: Snapshot = {
          cursor: 1,
          reviews: [],
          repositories: state.repositories,
          providers: [],
        }
        return jsonResponse(snapshot)
      }
      if (url === '/api/settings') {
        return jsonResponse({
          wallSeconds: { value: 600, source: 'default' },
          maxRequests: { value: 40, source: 'default' },
          maxToolCalls: { value: 80, source: 'default' },
          maxFindings: { value: 10, source: 'default' },
          maxFiles: { value: 200, source: 'default' },
          maxTokens: { value: 400_000, source: 'default' },
        })
      }
      if (url === '/api/repository-defaults') {
        if (method === 'PUT') {
          const body = requestBody(init, RepositoryDefaults)
          state.calls.push({ method, url, body })
          if (body) {
            state.defaults = { ...body }
          }
        }
        return jsonResponse(state.defaults)
      }
      if (method === 'POST' && url === '/api/host/sync') {
        state.calls.push({ method, url })
        return jsonResponse(state.repositories)
      }
      if (method === 'POST' && url === '/api/host/webhook') {
        state.calls.push({ method, url })
        if (state.webhookError) {
          return jsonResponse({ error: state.webhookError }, 400)
        }
        state.status = status({ webhook: { url: 'https://rook.example.test/api/github/webhook' } })
        return jsonResponse({ url: 'https://rook.example.test/api/github/webhook' })
      }
      if (method === 'POST' && url === '/api/github/registration') {
        state.calls.push({ method, url, body: requestBody(init, StartRegistration) })
        return jsonResponse({
          url: 'https://github.com/settings/apps/new?state=s1',
          manifest: '{"name":"Rook test"}',
          webhook: true,
        })
      }
      if (method === 'POST' && url === '/api/github/registration/complete') {
        state.calls.push({ method, url, body: requestBody(init, FinishRegistration) })
        state.status = status({ slug: 'rook-made' })
        return jsonResponse({ slug: 'rook-made' })
      }
      return jsonResponse({ error: `unmocked ${method} ${url}` }, 500)
    }),
  )
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  const history: RouterHistory = createMemoryHistory({ initialEntries: [path] })
  render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={createAppRouter(qc, history)} />
    </QueryClientProvider>,
  )
  return { state, history }
}

beforeEach(() => {
  installBrowserStubs({ desktop: true })
  FakeEventSource.instances = []
  vi.stubGlobal('EventSource', FakeEventSource)
  window.localStorage.clear()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const choose = async (select: HTMLElement, option: RegExp) => {
  fireEvent.keyDown(select, { key: 'ArrowDown' })
  fireEvent.click(await screen.findByRole('option', { hidden: true, name: option }))
}

const widgets: Repository = {
  id: 'r1',
  fullName: 'acme/widgets',
  installationId: 1,
  enabled: true,
  publish: true,
}

describe('Settings: new repositories', () => {
  it('shows the defaults and saves exact choices', async () => {
    const { state } = mount('/settings?section=defaults')
    expect(await screen.findByRole('heading', { name: 'New repositories' })).toBeTruthy()
    const mode = await screen.findByRole('combobox', { name: 'Review mode' })
    const summary = screen.getByRole('combobox', { name: 'Summary placement' })
    expect(mode.textContent).toContain('Manual only')
    expect(summary.textContent).toContain('PR description')
    expect(document.querySelector('select')).toBeNull()

    await choose(summary, /^Walkthrough comment/)
    await waitFor(() => expect(state.calls).toHaveLength(1))
    expect(state.calls[0]?.body).toEqual({ mode: 'manual', summary: 'comment' })

    await choose(mode, /^Automatic · Private/)
    await waitFor(() => expect(state.calls).toHaveLength(2))
    expect(state.calls[1]?.body).toEqual({ mode: 'private', summary: 'comment' })
  })

  it('asks before new repositories may post and mentions the App permission', async () => {
    const { state } = mount('/settings?section=defaults')
    const mode = await screen.findByRole('combobox', { name: 'Review mode' })
    await choose(mode, /^Automatic · Publish to GitHub/)
    expect(await screen.findByText('Post on new repositories?')).toBeTruthy()
    expect(state.calls).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Cancel', hidden: true }))
    await waitFor(() => expect(screen.queryByText('Post on new repositories?')).toBeNull())
    expect(state.calls).toEqual([])

    await choose(mode, /^Automatic · Publish to GitHub/)
    fireEvent.click(await screen.findByRole('button', { name: 'Allow posting', hidden: true }))
    await waitFor(() => expect(state.calls).toHaveLength(1))
    expect(state.calls[0]?.body).toEqual({ mode: 'publish', summary: 'description' })
    expect(await screen.findByText(/Posting needs write access to pull requests/)).toBeTruthy()
  })
})

describe('Repositories: adding repositories', () => {
  it('links to the App installation and syncs once when the user comes back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { state } = mount('/repositories', { repositories: [widgets] })
      const add = await screen.findByRole('link', { name: 'Add repositories' })
      expect(add.getAttribute('href')).toBe('https://github.com/apps/rook-app/installations/new')
      expect(add.getAttribute('target')).toBe('_blank')
      const syncs = () => state.calls.filter((c) => c.url === '/api/host/sync').length

      // Coming back without having left does nothing.
      act(() => {
        window.dispatchEvent(new Event('focus'))
      })
      fireEvent.click(add)
      act(() => {
        window.dispatchEvent(new Event('focus'))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(syncs()).toBe(0)

      act(() => {
        window.dispatchEvent(new Event('blur'))
      })
      // Focus and visibility arrive together on return: one sync.
      act(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('focus'))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      await waitFor(() => expect(syncs()).toBe(1))
      // Later focus changes don't sync again.
      act(() => {
        window.dispatchEvent(new Event('blur'))
        window.dispatchEvent(new Event('focus'))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(syncs()).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('points at the button when no repository is connected', async () => {
    mount('/repositories')
    expect(await screen.findByText('No repositories yet')).toBeTruthy()
    expect(screen.getByText(/Choose Add repositories/)).toBeTruthy()
  })
})

describe('Repositories: instant updates', () => {
  it('turns them on and then explains the steps left on GitHub', async () => {
    const { state } = mount('/repositories', { repositories: [widgets] })
    expect(await screen.findByText('Rook checks GitHub every 30 seconds.')).toBeTruthy()
    fireEvent.click(await screen.findByRole('button', { name: 'Set up instant updates' }))
    await waitFor(() => expect(state.calls.some((c) => c.url === '/api/host/webhook')).toBe(true))
    expect(await screen.findByText(/Waiting for the first update from GitHub/)).toBeTruthy()
    const settings = screen.getByRole('link', { name: 'App settings on GitHub' })
    expect(settings.getAttribute('href')).toBe('https://github.com/settings/apps/rook-app')
    expect(screen.getByText(/tick Active under Webhook/)).toBeTruthy()
    expect(
      screen.getByText(/Pull request, Issue comment and Pull request review comment/),
    ).toBeTruthy()
    expect(screen.getByText('https://rook.example.test/api/github/webhook')).toBeTruthy()
  })

  it('shows when updates arrive and reports a refused setup', async () => {
    mount('/repositories', {
      repositories: [widgets],
      status: status({
        webhook: {
          url: 'https://rook.example.test/api/github/webhook',
          lastDeliveryAt: '2026-12-16T10:00:00.000Z',
        },
      }),
    })
    expect(await screen.findByText(/Last update from GitHub/)).toBeTruthy()
    expect(screen.queryByText(/tick Active/)).toBeNull()
    cleanup()
    mount('/repositories', {
      repositories: [widgets],
      webhookError:
        'GitHub sends updates only over HTTPS. Open Rook at its HTTPS address and try again.',
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Set up instant updates' }))
    expect(await screen.findByText(/GitHub sends updates only over HTTPS/)).toBeTruthy()
  })
})

describe('Repositories: status check permission', () => {
  it('explains it once above the workspace and marks the switch', async () => {
    mount('/repositories', { repositories: [widgets], status: status({ checksDenied: true }) })
    const note = await screen.findByRole('note')
    expect(note.textContent).toContain('GitHub blocked a status check.')
    expect(note.textContent).toContain('read and write access to Checks')
    const link = within(note).getByRole('link', { name: 'Open app permissions' })
    expect(link.getAttribute('href')).toBe('https://github.com/settings/apps/rook-app/permissions')
    expect(screen.getAllByText('Permission needed')).toHaveLength(1)
  })

  it('shows no label when the check switch is off, and nothing when nothing was refused', async () => {
    mount('/repositories', {
      repositories: [{ ...widgets, progressChecks: false }],
      status: status({ checksDenied: true }),
    })
    await screen.findByRole('group', { name: 'Settings for acme/widgets' })
    expect(screen.queryByText('Permission needed')).toBeNull()
    cleanup()
    mount('/repositories', { repositories: [widgets] })
    await screen.findByRole('group', { name: 'Settings for acme/widgets' })
    expect(screen.queryByRole('note')).toBeNull()
    expect(screen.queryByText('Permission needed')).toBeNull()
  })
})

describe('GitHub App manifest flow', () => {
  it('posts the manifest to GitHub from the connect page', async () => {
    const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {})
    const { state } = mount('/repositories', { status: status(null) })
    fireEvent.click(await screen.findByRole('button', { name: 'Create with posting' }))
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
    expect(state.calls[0]?.body).toEqual({ posting: true })
    const form = document.body.querySelector<HTMLFormElement>('form[action^="https://github.com"]')
    expect(form?.method).toBe('post')
    expect(form?.action).toBe('https://github.com/settings/apps/new?state=s1')
    const field = form?.querySelector<HTMLInputElement>('input[name="manifest"]')
    expect(field?.value).toBe('{"name":"Rook test"}')
  })

  it('finishes once on return and removes the code from the address', async () => {
    const { state, history } = mount('/repositories?code=abc123&state=s1', {
      status: status(null),
    })
    await waitFor(() =>
      expect(state.calls.filter((c) => c.url === '/api/github/registration/complete')).toHaveLength(
        1,
      ),
    )
    expect(state.calls.find((c) => c.url === '/api/github/registration/complete')?.body).toEqual({
      code: 'abc123',
      state: 's1',
    })
    await waitFor(() => expect(history.location.search).toBe(''))
    await waitFor(() => expect(state.calls.some((c) => c.url === '/api/host/sync')).toBe(true))
    expect(state.calls.filter((c) => c.url === '/api/github/registration/complete')).toHaveLength(1)
  })
})

// Keep the contract helper honest about what the browser may send.
it('decodes only the declared defaults', () => {
  expect(Schema.is(RepositoryDefaults)({ mode: 'manual', summary: 'description' })).toBe(true)
  expect(Schema.is(RepositoryDefaults)({ mode: 'auto', summary: 'description' })).toBe(false)
})
