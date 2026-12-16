// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { Schema } from 'effect'
import type { PullRequest, Snapshot, Status } from '@rook/core'
import { createAppRouter } from './router'
import {
  FakeEventSource,
  installBrowserStubs,
  jsonResponse,
  requestBody,
  requestUrl,
} from './test/dom'
import { makeReview } from './test/factories'

const authed: Status = {
  auth: 'authenticated',
  mode: 'local',
  username: 'operator',
  github: { appId: '1', slug: 'rook-test' },
}

const pull = (number: number, overrides: Partial<PullRequest> = {}): PullRequest => ({
  ...makeReview().pr,
  number,
  title: `Change ${number}`,
  headSha: `${number}`.repeat(40).slice(0, 40),
  ...overrides,
})

const setting = (value: number) => ({ value, source: 'default' })

function setup(options: { pulls: () => Array<PullRequest>; reviews?: Snapshot['reviews'] }) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = []
  const snapshot: Snapshot = {
    cursor: 1,
    reviews: options.reviews ?? [],
    repositories: [
      { id: 'repo1', fullName: 'acme/widgets', installationId: 1, enabled: false, publish: false },
      { id: 'repo2', fullName: 'acme/gadgets', installationId: 1, enabled: false, publish: false },
    ],
    providers: [
      { id: 'p1', name: 'Main', baseUrl: 'https://llm.example.com/v1', model: 'm', hasKey: true },
    ],
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input).split('?')[0]
      const method = init?.method ?? 'GET'
      calls.push({ method, url, body: requestBody(init, Schema.Unknown) })
      if (url === '/api/status') {
        return jsonResponse(authed)
      }
      if (url === '/api/snapshot') {
        return jsonResponse(snapshot)
      }
      if (url === '/api/settings') {
        return jsonResponse({
          wallSeconds: setting(900),
          maxRequests: setting(100),
          maxToolCalls: setting(100),
          maxFindings: setting(20),
          maxFiles: setting(100),
          maxTokens: setting(500_000),
        })
      }
      if (url === '/api/repositories/repo1/pulls' || url === '/api/repositories/repo2/pulls') {
        return jsonResponse(options.pulls())
      }
      if (method === 'POST' && url === '/api/reviews') {
        return jsonResponse(makeReview({ id: 'started' }))
      }
      return jsonResponse({ error: `unmocked ${method} ${url}` }, 500)
    }),
  )
  return calls
}

function open(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  const router = createAppRouter(qc, createMemoryHistory({ initialEntries: [path] }))
  render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return router
}

// jsdom has no modal top layer, so role queries inside the dialog must include hidden nodes.
const dialog = () => screen.findByRole('dialog', { hidden: true })
const button = (name: string | RegExp) =>
  screen.getByRole<HTMLButtonElement>('button', { name, hidden: true })

beforeEach(() => {
  installBrowserStubs({ desktop: true })
  FakeEventSource.instances = []
  vi.stubGlobal('EventSource', FakeEventSource)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

// The picker folds to the chosen pull request; Change reopens it.
const change = () => fireEvent.click(button('Change pull request'))
const posted = (calls: ReturnType<typeof setup>) => calls.find((c) => c.method === 'POST')?.body

async function pick(n: number, calls = setup({ pulls: () => [pull(1), pull(2)] })) {
  const router = open('/new')
  await dialog()
  await waitFor(() => expect(screen.getByText(`Change ${n}`)).toBeTruthy())
  fireEvent.click(screen.getByText(`Change ${n}`))
  await waitFor(() => expect(router.state.location.search).toMatchObject({ pr: n }))
  return { calls, router }
}

describe('new review dialog', () => {
  it('names the provider host, and starts only a visible selection', async () => {
    const calls = setup({ pulls: () => [pull(1), pull(2)] })
    const router = open('/new')
    const box = await dialog()
    expect(box.textContent).toContain('New review')
    expect(box.textContent).toContain('Nothing is posted to GitHub')
    expect(box.textContent).toContain('llm.example.com')

    const start = await waitFor(() => {
      const b = button('Start private review')
      expect(screen.getByText('Change 2')).toBeTruthy()
      return b
    })
    expect(start.disabled).toBe(true)

    fireEvent.click(screen.getByText('Change 2'))
    await waitFor(() => expect(router.state.location.search).toMatchObject({ pr: 2 }))
    expect(start.disabled).toBe(false)

    // The list folds to the chosen pull request, which stays visible.
    expect(screen.queryByRole('radiogroup', { name: 'Pull requests', hidden: true })).toBeNull()
    expect(screen.getByText('Change 2')).toBeTruthy()
    expect(screen.queryByText('Change 1')).toBeNull()

    // Filtering the selection out of view disables the action again.
    change()
    fireEvent.change(screen.getByRole('searchbox', { hidden: true }), {
      target: { value: 'nothing-like-this' },
    })
    expect(start.disabled).toBe(true)
    fireEvent.change(screen.getByRole('searchbox', { hidden: true }), { target: { value: '' } })
    expect(start.disabled).toBe(false)

    fireEvent.click(start)
    await waitFor(() => expect(router.state.location.pathname).toBe('/reviews/started'))
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      repositoryId: 'repo1',
      number: 2,
      providerId: 'p1',
      headSha: pull(2).headSha,
    })
  })

  it('folds to the chosen pull request, and Change and Refresh work from there', async () => {
    let list = [pull(1), pull(2)]
    const calls = setup({ pulls: () => list })
    open('/new?pr=2')
    await dialog()
    await waitFor(() => expect(screen.getByText('Change 2')).toBeTruthy())
    expect(screen.queryByRole('radiogroup', { name: 'Pull requests', hidden: true })).toBeNull()
    expect(screen.queryByRole('searchbox', { hidden: true })).toBeNull()
    const pullCalls = () => calls.filter((c) => c.url.endsWith('/pulls')).length
    const before = pullCalls()

    // Refreshing needs no list: it reloads in place.
    fireEvent.click(button('Refresh pull requests'))
    await waitFor(() => expect(pullCalls()).toBe(before + 1))

    // Change reopens the list with the selection checked, and choosing again folds it.
    change()
    const radios = await screen.findAllByRole<HTMLInputElement>('radio', { hidden: true })
    expect(radios.find((r) => r.checked)?.value).toBe('2')
    fireEvent.click(screen.getByText('Change 1'))
    await waitFor(() => expect(screen.queryByRole('radiogroup', { hidden: true })).toBeNull())
    expect(screen.queryByText('Change 2')).toBeNull()
    expect(screen.getByText('Change 1')).toBeTruthy()

    // A selection that disappears upstream reopens the list instead of keeping a stale card.
    list = [pull(2)]
    fireEvent.click(button('Refresh pull requests'))
    await waitFor(() => expect(screen.getByRole('radiogroup', { hidden: true })).toBeTruthy())
    expect(button('Start private review').disabled).toBe(true)
  })

  it('keeps fork consent when the same pull request is chosen again', async () => {
    setup({ pulls: () => [pull(3, { fork: true }), pull(4)] })
    open('/new?pr=3')
    await dialog()
    await waitFor(() => expect(screen.getByText('Change 3')).toBeTruthy())
    const trust = screen.getByLabelText<HTMLInputElement>(/Allow sending code from this fork/)
    fireEvent.click(trust)
    expect(trust.checked).toBe(true)

    change()
    fireEvent.click(screen.getByRole('radio', { name: /Change 3/, hidden: true }))
    await waitFor(() => expect(screen.queryByRole('radiogroup', { hidden: true })).toBeNull())
    expect(trust.checked).toBe(true)

    // Another pull request never inherits it.
    change()
    fireEvent.click(screen.getByText('Change 4'))
    await waitFor(() =>
      expect(screen.queryByLabelText(/Allow sending code from this fork/)).toBeNull(),
    )
  })

  it('needs fresh fork consent bound to the provider host and exact revision', async () => {
    let head = pull(3, { fork: true })
    const calls = setup({ pulls: () => [head] })
    open('/new?pr=3')
    await dialog()
    await waitFor(() => expect(screen.getByText('Change 3')).toBeTruthy())
    const start = button('Start private review')
    expect(start.disabled).toBe(true)

    const trust = screen.getByLabelText<HTMLInputElement>(/Allow sending code from this fork/)
    expect(trust.closest('label')?.textContent).toContain('llm.example.com')
    expect(trust.closest('label')?.textContent).toContain(head.headSha.slice(0, 7))
    fireEvent.click(trust)
    expect(start.disabled).toBe(false)

    // A new head invalidates the consent given for the old one.
    head = { ...head, headSha: 'f'.repeat(40) }
    fireEvent.click(button('Refresh pull requests'))
    await waitFor(() => expect(trust.closest('label')?.textContent).toContain('fffffff'))
    expect(trust.checked).toBe(false)
    expect(start.disabled).toBe(true)
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('shows the status of an earlier review at this head or an older one', async () => {
    const p1 = pull(1)
    const p2 = pull(2)
    setup({
      pulls: () => [p1, p2],
      reviews: [
        makeReview({ id: 'a', pr: p1, phase: 'failed', error: 'x' }),
        makeReview({ id: 'b', pr: { ...p2, headSha: 'e'.repeat(40) }, phase: 'cancelled' }),
      ],
    })
    open('/new')
    await dialog()
    expect(
      await screen.findByRole('link', { name: 'View review · Failed', hidden: true }),
    ).toBeTruthy()
    expect(
      screen.getByRole('link', { name: /View earlier review at eeeeeee/, hidden: true }),
    ).toBeTruthy()
  })

  it('keeps it to one private pass, with no budget to set', async () => {
    const { calls } = await pick(1)
    const box = await dialog()
    expect(screen.queryByRole('switch', { name: /continue/i, hidden: true })).toBeNull()
    expect(screen.queryByLabelText(/budget/i)).toBeNull()
    // The cost is still disclosed next to the model, with the host the code goes to.
    expect(box.textContent).toContain('Your provider may charge for the tokens this review uses.')
    fireEvent.click(button('Start private review'))
    await waitFor(() => expect(posted(calls)).toBeTruthy())
    expect(posted(calls)).not.toHaveProperty('maxTotalTokens')
  })

  it('finds a repository by typing and moves the pull request list to it', async () => {
    const calls = setup({ pulls: () => [pull(1)] })
    const router = open('/new')
    await dialog()
    const repo = screen.getByRole<HTMLInputElement>('combobox', {
      name: 'Repository',
      hidden: true,
    })
    await waitFor(() => expect(repo.value).toBe('acme/widgets'))
    fireEvent.focus(repo)
    fireEvent.change(repo, { target: { value: 'gadg' } })
    const option = await screen.findByRole('option', { name: 'acme/gadgets', hidden: true })
    expect(screen.queryByRole('option', { name: 'acme/widgets', hidden: true })).toBeNull()
    fireEvent.click(option)
    await waitFor(() => expect(router.state.location.search).toMatchObject({ repo: 'repo2' }))
    await waitFor(() =>
      expect(calls.some((c) => c.url === '/api/repositories/repo2/pulls')).toBe(true),
    )
  })

  it('uses no semicolons or long dashes', async () => {
    await pick(1)
    expect((await dialog()).textContent).not.toMatch(/[;–—]/)
  })

  it('closes on Escape and Cancel, keeping the inbox search without stacking history', async () => {
    setup({ pulls: () => [pull(1)] })
    const router = open('/new?q=cache&f=active')
    await dialog()
    fireEvent.keyDown(await dialog(), { key: 'Escape' })
    await waitFor(() => expect(router.state.location.pathname).toBe('/reviews'))
    expect(router.state.location.search).toMatchObject({ q: 'cache', f: 'active' })
    expect(router.history.length).toBe(1)
  })

  it('closes with Cancel', async () => {
    setup({ pulls: () => [pull(1)] })
    const router = open('/new?q=cache')
    await dialog()
    await waitFor(() => expect(screen.getByText('Change 1')).toBeTruthy())
    fireEvent.click(button('Cancel'))
    await waitFor(() => expect(router.state.location.pathname).toBe('/reviews'))
    expect(router.state.location.search).toMatchObject({ q: 'cache' })
  })
})
