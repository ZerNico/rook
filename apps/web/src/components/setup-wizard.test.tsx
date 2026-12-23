// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import type { RouterHistory } from '@tanstack/react-router'
import { Schema } from 'effect'
import { FinishRegistration, RepositoryFlags, SaveProvider, StartRegistration } from '@rook/api'
import { RepositoryDefaults } from '@rook/core/schemas'
import type {
  Provider,
  ProviderCheck,
  Repository,
  RepositoryDefaults as Defaults,
  Snapshot,
  Status,
} from '@rook/core'
import { createAppRouter } from '../router'
import {
  FakeEventSource,
  installBrowserStubs,
  jsonResponse,
  requestBody,
  requestUrl,
} from '../test/dom'
import { resumeStep, setupSummary } from '../lib/setup'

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
  providers: Array<Provider>
  defaults: Defaults
  checks: Array<ProviderCheck>
  testError?: string
  calls: Array<{ method: string; url: string; body?: unknown }>
}

function mount(path: string, world: Partial<World> = {}) {
  const state: World = {
    status: status(null),
    repositories: [],
    providers: [],
    defaults: { mode: 'manual', summary: 'description' },
    checks: [{ name: 'Connects', ok: true }],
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
          providers: state.providers,
        }
        return jsonResponse(snapshot)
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
      if (method === 'POST' && url === '/api/github/registration') {
        const body = requestBody(init, StartRegistration)
        state.calls.push({ method, url, body })
        return jsonResponse({
          url: body?.owner
            ? `https://github.com/organizations/${body.owner}/settings/apps/new?state=s1`
            : 'https://github.com/settings/apps/new?state=s1',
          manifest: '{"name":"Rook test"}',
          webhook: false,
        })
      }
      if (method === 'POST' && url === '/api/github/registration/complete') {
        state.calls.push({ method, url, body: requestBody(init, FinishRegistration) })
        state.status = status({ slug: 'rook-made' })
        return jsonResponse({ slug: 'rook-made' })
      }
      if (method === 'PATCH' && url.startsWith('/api/repositories/')) {
        const body = requestBody(init, RepositoryFlags)
        state.calls.push({ method, url, body })
        const id = url.split('/')[3]
        state.repositories = state.repositories.map((r) =>
          r.id === id && body ? { ...r, ...body } : r,
        )
        return jsonResponse(state.repositories.find((r) => r.id === id))
      }
      if (method === 'POST' && url === '/api/providers') {
        const body = requestBody(init, SaveProvider)
        state.calls.push({ method, url, body })
        const saved: Provider = {
          id: body?.id ?? 'p-new',
          name: body?.name ?? '',
          baseUrl: body?.baseUrl ?? '',
          model: body?.model ?? '',
          hasKey: Boolean(body?.apiKey),
        }
        state.providers = [saved]
        return jsonResponse(saved)
      }
      if (method === 'POST' && /^\/api\/providers\/[^/]+\/test$/.test(url)) {
        state.calls.push({ method, url })
        return state.testError
          ? jsonResponse({ error: state.testError }, 502)
          : jsonResponse(state.checks)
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

const access = () =>
  Array.from(document.querySelectorAll('dl > div')).map((row) =>
    Array.from(row.children)
      .map((cell) => cell.textContent)
      .join(': '),
  )

const widgets: Repository = {
  id: '101',
  fullName: 'acme/widgets',
  installationId: 1,
  enabled: true,
  publish: true,
}
const gadgets: Repository = {
  id: '102',
  fullName: 'acme/gadgets',
  installationId: 1,
  enabled: false,
  publish: false,
}
const openai: Provider = {
  id: 'p1',
  name: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-5',
  hasKey: true,
}

describe('Setup wizard: connect GitHub', () => {
  it('starts a fresh install at step 1 and lists what each choice requests', async () => {
    mount('/welcome')
    expect(await screen.findByRole('heading', { name: 'Connect GitHub' })).toBeTruthy()
    const steps = screen.getByRole('list', { name: 'Setup steps' })
    expect(within(steps).getAllByRole('listitem')[0]?.getAttribute('aria-current')).toBe('step')
    const post = screen.getByRole('radio', { name: /Post reviews/ })
    expect(post.getAttribute('aria-checked')).toBe('true')
    expect(access()).toEqual([
      'Repository metadata: Read',
      'Code: Read and write',
      'Pull requests: Read and write',
      'Checks: Read and write',
    ])
    // jsdom runs on http://localhost, which GitHub can't reach.
    expect(screen.getByText(/checks for changes every 30 seconds/)).toBeTruthy()

    fireEvent.click(screen.getByRole('radio', { name: /Read only/ }))
    await waitFor(() =>
      expect(access()).toEqual(['Repository metadata: Read', 'Code: Read', 'Pull requests: Read']),
    )
    expect(screen.getByRole('button', { name: 'Skip' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull()
  })

  it('saves the choice as the new repository mode, then hands the manifest to GitHub', async () => {
    const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {})
    const { state } = mount('/welcome')
    fireEvent.click(await screen.findByRole('button', { name: 'Create App on GitHub' }))
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
    expect(state.calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['PUT', '/api/repository-defaults', { mode: 'publish', summary: 'description' }],
      ['POST', '/api/github/registration', { posting: true, returnTo: 'welcome' }],
    ])
    const form = document.body.querySelector<HTMLFormElement>('form[action^="https://github.com"]')
    expect(form?.action).toBe('https://github.com/settings/apps/new?state=s1')
  })

  it('creates a read-only App for an organization and refuses anything but a bare login', async () => {
    const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {})
    const { state } = mount('/welcome')
    fireEvent.click(await screen.findByRole('radio', { name: /Read only/ }))
    await choose(screen.getByRole('combobox', { name: 'Owner' }), /^An organization/)
    const org = await screen.findByLabelText('Organization')
    fireEvent.change(org, { target: { value: 'https://github.com/acme' } })
    expect(
      await screen.findByText(/Use the name from the organization’s GitHub address/),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Create App on GitHub' }))
    expect(state.calls).toEqual([])

    fireEvent.change(org, { target: { value: 'acme-labs' } })
    expect(screen.queryByText(/Use the name from the organization’s GitHub address/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Create App on GitHub' }))
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
    expect(state.calls.map((c) => c.body)).toEqual([
      { mode: 'private', summary: 'description' },
      { posting: false, owner: 'acme-labs', returnTo: 'welcome' },
    ])
    const form = Array.from(
      document.body.querySelectorAll<HTMLFormElement>('form[action^="https://github.com"]'),
    ).at(-1)
    expect(form?.action).toBe(
      'https://github.com/organizations/acme-labs/settings/apps/new?state=s1',
    )
  })

  it('reveals the manual App form', async () => {
    mount('/welcome')
    const toggle = await screen.findByRole('button', { name: 'I already have an App' })
    expect(screen.queryByLabelText('App ID')).toBeNull()
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByLabelText('App ID')).toBeTruthy()
    expect(screen.getByLabelText('Private key')).toBeTruthy()
  })

  it('finishes the manifest return once and continues at step 2', async () => {
    const { state, history } = mount('/welcome?code=abc123&state=s1')
    expect(await screen.findByRole('heading', { name: 'Choose repositories' })).toBeTruthy()
    await waitFor(() => expect(state.calls.some((c) => c.url === '/api/host/sync')).toBe(true))
    const finished = state.calls.filter((c) => c.url === '/api/github/registration/complete')
    expect(finished).toHaveLength(1)
    expect(finished[0]?.body).toEqual({ code: 'abc123', state: 's1' })
    expect(history.location.search).toBe('?step=repositories')
    expect(await screen.findByText('rook-made')).toBeTruthy()
  })

  it('shows an existing connection and lets you continue', async () => {
    const { history } = mount('/welcome?step=github', { status: status() })
    expect(await screen.findByText('rook-app')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Create App on GitHub' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByRole('heading', { name: 'Choose repositories' })).toBeTruthy()
    expect(history.location.search).toBe('?step=repositories')
    // The heading takes focus when the step changes.
    expect(document.activeElement?.textContent).toBe('Choose repositories')
  })
})

describe('Setup wizard: resuming', () => {
  it('derives the step from server state', () => {
    expect(resumeStep({ connected: false, repositories: 0, providers: 0 })).toBe('github')
    expect(resumeStep({ connected: true, repositories: 0, providers: 0 })).toBe('repositories')
    expect(resumeStep({ connected: true, repositories: 2, providers: 0 })).toBe('model')
    expect(resumeStep({ connected: true, repositories: 2, providers: 1 })).toBe('done')
    // A model without repositories still needs repositories.
    expect(resumeStep({ connected: true, repositories: 0, providers: 1 })).toBe('repositories')
  })

  it('opens a partly set up installation at the first open step', async () => {
    mount('/welcome', { status: status(), repositories: [widgets] })
    expect(await screen.findByRole('heading', { name: 'Add a model' })).toBeTruthy()
    const items = within(screen.getByRole('list', { name: 'Setup steps' })).getAllByRole('listitem')
    expect(items.map((li) => li.textContent)).toEqual([
      'GitHub, done',
      'Repositories, done',
      '3Model',
      '4Done',
    ])
    expect(items[2]?.getAttribute('aria-current')).toBe('step')
  })
})

describe('Setup wizard: repositories', () => {
  it('links to the installation page and lists repositories with their mode', async () => {
    const { state } = mount('/welcome?step=repositories', {
      status: status(),
      repositories: [widgets, gadgets],
    })
    const install = await screen.findByRole('link', { name: /Choose on GitHub/ })
    expect(install.getAttribute('href')).toBe('https://github.com/apps/rook-app/installations/new')
    expect(install.getAttribute('target')).toBe('_blank')
    const widgetsMode = screen.getByRole('combobox', { name: 'Reviews for acme/widgets' })
    expect(widgetsMode.textContent).toContain('Review and post')
    expect(
      screen.getByRole('combobox', { name: 'Reviews for acme/gadgets' }).textContent,
    ).toContain('Manual only')
    expect(screen.getByText(/opened from now on. Older ones are left alone/)).toBeTruthy()

    await choose(widgetsMode, /^Private/)
    await waitFor(() => expect(state.calls).toHaveLength(1))
    expect(state.calls[0]).toMatchObject({
      method: 'PATCH',
      url: '/api/repositories/101',
      body: { enabled: true, publish: false },
    })
    expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy()
  })

  it('has an empty state and can be skipped before anything is installed', async () => {
    const { state } = mount('/welcome?step=repositories', { status: status() })
    expect(await screen.findByText('No repositories yet')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(state.calls.some((c) => c.url === '/api/host/sync')).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
    expect(await screen.findByRole('heading', { name: 'Add a model' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(await screen.findByRole('heading', { name: 'Choose repositories' })).toBeTruthy()
  })
})

describe('Setup wizard: model', () => {
  it('fills only the endpoint from a preset', async () => {
    mount('/welcome?step=model', { status: status(), repositories: [widgets] })
    const endpoint = await screen.findByLabelText<HTMLInputElement>('Endpoint')
    const model = screen.getByLabelText<HTMLInputElement>('Model')
    fireEvent.click(screen.getByRole('button', { name: 'OpenRouter' }))
    expect(endpoint.value).toBe('https://openrouter.ai/api/v1')
    expect(model.value).toBe('')
    expect(screen.getByRole('button', { name: 'OpenRouter' }).getAttribute('aria-pressed')).toBe(
      'true',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Ollama' }))
    expect(endpoint.value).toBe('http://localhost:11434/v1')
    expect(screen.getByText(/localhost means the machine or container Rook runs in/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Other' }))
    expect(endpoint.value).toBe('')
    expect(screen.getByRole('button', { name: 'Other' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByText(/localhost means/)).toBeNull()
  })

  it('saves before testing and shows failed checks', async () => {
    const { state } = mount('/welcome?step=model', {
      status: status(),
      repositories: [widgets],
      checks: [
        { name: 'Connects', ok: true },
        { name: 'Calls tools', ok: false, detail: 'The model ignored the tool.' },
      ],
    })
    fireEvent.click(await screen.findByRole('button', { name: 'OpenAI' }))
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gpt-5' } })
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-synthetic' } })
    // Nothing was sent anywhere yet, and the button says it saves first.
    expect(state.calls).toEqual([])
    expect(
      screen.getByText(
        'Save and test sends a short test prompt to the endpoint, not repository code.',
      ),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save and test' }))
    expect(await screen.findByText('Some checks failed.')).toBeTruthy()
    expect(screen.getByText('The model ignored the tool.')).toBeTruthy()
    expect(state.calls.map((c) => c.url)).toEqual(['/api/providers', '/api/providers/p-new/test'])
    expect(state.calls[0]?.body).toEqual({
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5',
      apiKey: 'sk-synthetic',
    })
    expect(screen.getByLabelText<HTMLInputElement>('API key').value).toBe('')
  })

  it('reports a test that could not run', async () => {
    mount('/welcome?step=model', {
      status: status(),
      repositories: [widgets],
      testError: 'The endpoint refused the connection',
    })
    fireEvent.change(await screen.findByLabelText('Endpoint'), {
      target: { value: 'https://llm.example.test/v1' },
    })
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'm-large' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save and test' }))
    expect(await screen.findByText(/The test didn’t run: The endpoint refused/)).toBeTruthy()
  })

  it('keeps an existing provider and continues without saving', async () => {
    const { state } = mount('/welcome?step=model', {
      status: status(),
      repositories: [widgets],
      providers: [openai],
    })
    expect((await screen.findByLabelText<HTMLInputElement>('Model')).value).toBe('gpt-5')
    expect(screen.getByText('Leave it empty to keep the saved key.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByRole('heading', { name: 'Rook is ready' })).toBeTruthy()
    expect(state.calls).toEqual([])
  })
})

describe('Setup wizard: done', () => {
  it('asks for a repository before calling Rook ready, and states polling until GitHub delivers', async () => {
    mount('/welcome?step=done', {
      status: status({ webhook: { url: 'https://rook.example.test/api/github/webhook' } }),
      providers: [openai],
    })
    expect(await screen.findByRole('heading', { name: 'Setup isn’t finished' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Rook is ready' })).toBeNull()
    expect(access()).toContain('Updates: Rook checks GitHub every 30 seconds')
    fireEvent.click(screen.getByRole('button', { name: 'Connect a repository' }))
    expect(await screen.findByRole('heading', { name: 'Choose repositories' })).toBeTruthy()
  })

  it('summarizes what is set up', async () => {
    mount('/welcome?step=done', {
      status: status({
        webhook: {
          url: 'https://rook.example.test/api/github/webhook',
          lastDeliveryAt: '2026-12-16T10:00:00.000Z',
        },
      }),
      repositories: [widgets, gadgets],
      providers: [openai],
    })
    expect(await screen.findByRole('heading', { name: 'Rook is ready' })).toBeTruthy()
    expect(access()).toEqual([
      'GitHub: rook-app, posting on',
      'Reviewing: 1 repository, new pull requests',
      'Model: gpt-5 on api.openai.com',
      'Updates: Instant, through GitHub',
    ])
    expect(screen.getByText(/reviewed when they match the repository’s rules/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Go to inbox' }).getAttribute('href')).toBe('/reviews')
    expect(
      screen.getByRole('link', { name: 'Review an open pull request' }).getAttribute('href'),
    ).toBe('/new')
  })

  it('names what is missing and links back to it', async () => {
    mount('/welcome?step=done', { status: status(null) })
    expect(await screen.findByRole('heading', { name: 'Setup isn’t finished' })).toBeTruthy()
    expect(access()).toEqual([
      'GitHub: Not connected Set up',
      'Reviewing: Nothing yet',
      'Model: Not added Set up',
      'Updates: Rook checks GitHub every 30 seconds',
    ])
    expect(screen.queryByRole('link', { name: 'Review an open pull request' })).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: 'Set up' })[1])
    expect(await screen.findByRole('heading', { name: 'Add a model' })).toBeTruthy()
  })

  it('reports posting off for a read-only setup', () => {
    const summary = setupSummary({
      status: status(),
      slug: 'rook-app',
      repositories: [{ ...widgets, publish: false }],
      providers: [openai],
      defaults: { mode: 'private', summary: 'description' },
    })
    expect(summary.github).toBe('rook-app, posting off')
    expect(summary.updates).toBe('Rook checks GitHub every 30 seconds')
  })
})

describe('Setup wizard: entry points', () => {
  it('links from the empty inbox until Rook is set up', async () => {
    mount('/reviews')
    const link = await screen.findByRole('link', { name: 'Set up Rook' })
    expect(link.getAttribute('href')).toBe('/welcome')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('stays out of the way once a host and a model exist', async () => {
    mount('/reviews', { status: status(), repositories: [widgets], providers: [openai] })
    expect(await screen.findByText(/Automatic reviews are on for 1 repository/)).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Set up Rook' })).toBeNull()
  })

  it('can be run again from Settings', async () => {
    mount('/settings', { status: status() })
    const again = await screen.findByRole('link', { name: 'Run setup again' })
    expect(again.getAttribute('href')).toBe('/welcome')
  })
})

it('sends only declared registration fields', () => {
  expect(Schema.is(StartRegistration)({ posting: true, owner: 'acme' })).toBe(true)
  expect(Schema.is(StartRegistration)({ posting: true, owner: 'acme/x' })).toBe(false)
  expect(Schema.is(StartRegistration)({ posting: true, returnTo: 'elsewhere' })).toBe(false)
})
