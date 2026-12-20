// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { Schema } from 'effect'
import { RepositoryFlags } from '@rook/api'
import type { Learning, Provider, Repository, ReviewSettings, Snapshot, Status } from '@rook/core'
import { createAppRouter } from '../router'
import { clearProviderTests, recordProviderTest } from '../lib/provider-tests'
import {
  FakeEventSource,
  installBrowserStubs,
  jsonResponse,
  requestBody,
  requestUrl,
} from '../test/dom'

const DescriptionSummaryBody = Schema.Struct({
  descriptionSummary: Schema.Boolean,
  summaryDisabled: Schema.optionalKey(Schema.Boolean),
})

const connected: Status = {
  auth: 'authenticated',
  mode: 'local',
  username: 'operator',
  github: { appId: '4242', slug: 'rook-app' },
}

const repo = (over: Partial<Repository> & Pick<Repository, 'id' | 'fullName'>): Repository => ({
  installationId: 1,
  enabled: false,
  publish: false,
  ...over,
})

const provider = (over: Partial<Provider> & Pick<Provider, 'id' | 'name'>): Provider => ({
  baseUrl: 'https://llm.example.com/v1',
  model: 'm-large',
  hasKey: true,
  ...over,
})

const settings: ReviewSettings = {
  wallSeconds: { value: 600, source: 'default' },
  maxRequests: { value: 40, source: 'default' },
  maxToolCalls: { value: 80, source: 'default' },
  maxFindings: { value: 10, source: 'default' },
  maxFiles: { value: 200, source: 'default' },
  maxTokens: { value: 400_000, source: 'default' },
  investigators: { value: 1, source: 'default' },
}

const ResolveBody = Schema.Struct({ resolveAddressed: Schema.Boolean })
const ProgressBody = Schema.Struct({
  progressChecks: Schema.Boolean,
  progressComment: Schema.Boolean,
})

const LearningEditBody = Schema.Struct({
  text: Schema.String,
  path: Schema.NullOr(Schema.String),
  state: Schema.Literals(['active', 'disabled', 'pending']),
  updatedAt: Schema.String,
})
const ReplyBody = Schema.Struct({ replyInThreads: Schema.Boolean })
const ApprovalBody = Schema.Struct({ approveLearnings: Schema.Boolean })

const SkipRulesBody = Schema.Struct({
  authors: Schema.Array(Schema.String),
  titleKeywords: Schema.Array(Schema.String),
})

const BaseBranchesBody = Schema.Struct({
  baseBranches: Schema.NullOr(Schema.Array(Schema.String)),
})

interface World {
  /** Learnings per repository ID. */
  learnings: Record<string, Array<Learning>>
  learningPatches: Array<{ id: string; learningId: string; body: unknown }>
  learningDeletes: Array<string>
  replyPatches: Array<{ id: string; body: unknown }>
  approvalPatches: Array<{ id: string; body: unknown }>
  /** Makes saving a learning fail with this status and message. */
  failLearning?: { status: number; error: string }
  /** Bodies sent to the skip-rules endpoint. */
  skipPatches: Array<{ id: string; body: unknown }>
  /** Bodies sent to the target-branches endpoint. */
  branchPatches: Array<{ id: string; baseBranches: ReadonlyArray<string> | null }>
  /** Makes the target-branches endpoint fail. */
  failBranches?: boolean
  progressPatches: Array<{ id: string; body: unknown }>
  resolvePatches: Array<{ id: string; body: unknown }>
  /** Makes the progress endpoint fail. */
  failProgress?: boolean
  status: Status
  repositories: Array<Repository>
  providers: Array<Provider>
  patches: Array<{ id: string; flags: unknown }>
  descriptionPatches: Array<{ id: string; body: unknown }>
  /** Provider ids made the default for automatic reviews. */
  defaulted: Array<string>
  /** Makes the description-summary endpoint fail. */
  failDescription?: boolean
}

function mount(path: string, world: Partial<World> = {}) {
  const state: World = {
    status: connected,
    repositories: [],
    providers: [],
    patches: [],
    descriptionPatches: [],
    progressPatches: [],
    resolvePatches: [],
    branchPatches: [],
    skipPatches: [],
    defaulted: [],
    learnings: {},
    learningPatches: [],
    learningDeletes: [],
    replyPatches: [],
    approvalPatches: [],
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
      if (url === '/api/settings') {
        return jsonResponse(settings)
      }
      if (url === '/api/repository-defaults' && method === 'GET') {
        return jsonResponse({ mode: 'manual', summary: 'description' })
      }
      const makeDefault = /^\/api\/providers\/([^/]+)\/default$/.exec(url)
      if (method === 'POST' && makeDefault) {
        const id = decodeURIComponent(makeDefault[1] ?? '')
        const chosen = state.providers.find((p) => p.id === id)
        if (!chosen) {
          return jsonResponse({ error: 'missing' }, 404)
        }
        state.defaulted.push(id)
        // The first saved provider is the default for automatic reviews.
        state.providers = [chosen, ...state.providers.filter((p) => p.id !== id)]
        return jsonResponse(chosen)
      }
      const summary = /^\/api\/repositories\/([^/]+)\/description-summary$/.exec(url)
      if (method === 'PATCH' && summary) {
        if (state.failDescription) {
          return jsonResponse({ error: 'Rook could not save that.' }, 409)
        }
        const id = decodeURIComponent(summary[1] ?? '')
        const body = requestBody(init, DescriptionSummaryBody)
        state.descriptionPatches.push({ id, body })
        const index = state.repositories.findIndex((r) => r.id === id)
        const current = state.repositories[index]
        if (!current || !body) {
          return jsonResponse({ error: 'missing' }, 404)
        }
        const { summaryDisabled: _previous, ...rest } = current
        const next = {
          ...rest,
          descriptionSummary: body.descriptionSummary,
          ...(body.summaryDisabled ? { summaryDisabled: true } : null),
        }
        state.repositories = state.repositories.map((r) => (r.id === id ? next : r))
        return jsonResponse(next)
      }
      const branches = /^\/api\/repositories\/([^/]+)\/base-branches$/.exec(url)
      if (method === 'PATCH' && branches) {
        if (state.failBranches) {
          return jsonResponse({ error: 'That is not a valid branch pattern.' }, 400)
        }
        const id = decodeURIComponent(branches[1] ?? '')
        const body = requestBody(init, BaseBranchesBody)
        const current = state.repositories.find((r) => r.id === id)
        if (!current || !body) {
          return jsonResponse({ error: 'missing' }, 404)
        }
        state.branchPatches.push({ id, baseBranches: body.baseBranches })
        const { baseBranches: _previous, ...rest } = current
        const next = {
          ...rest,
          ...(body.baseBranches ? { baseBranches: [...body.baseBranches] } : null),
        }
        state.repositories = state.repositories.map((r) => (r.id === id ? next : r))
        return jsonResponse(next)
      }
      const skip = /^\/api\/repositories\/([^/]+)\/skip-rules$/.exec(url)
      if (method === 'PATCH' && skip) {
        const id = decodeURIComponent(skip[1] ?? '')
        const body = requestBody(init, SkipRulesBody)
        const current = state.repositories.find((r) => r.id === id)
        if (!current || !body) {
          return jsonResponse({ error: 'missing' }, 404)
        }
        state.skipPatches.push({ id, body })
        const { skipAuthors: _a, skipTitleKeywords: _k, ...rest } = current
        const next = {
          ...rest,
          ...(body.authors.length ? { skipAuthors: [...body.authors] } : null),
          ...(body.titleKeywords.length ? { skipTitleKeywords: [...body.titleKeywords] } : null),
        }
        state.repositories = state.repositories.map((r) => (r.id === id ? next : r))
        return jsonResponse(next)
      }
      const resolving = /^\/api\/repositories\/([^/]+)\/thread-resolution$/.exec(url)
      if (method === 'PATCH' && resolving) {
        const id = decodeURIComponent(resolving[1] ?? '')
        const body = requestBody(init, ResolveBody)
        const current = state.repositories.find((r) => r.id === id)
        if (!current || !body) {
          return jsonResponse({ error: 'missing' }, 404)
        }
        state.resolvePatches.push({ id, body })
        const { resolveAddressed: _old, ...rest } = current
        const next = body.resolveAddressed ? rest : { ...rest, resolveAddressed: false }
        state.repositories = state.repositories.map((r) => (r.id === id ? next : r))
        return jsonResponse(next)
      }
      const learningList = /^\/api\/repositories\/([^/]+)\/learnings$/.exec(url)
      if (method === 'GET' && learningList) {
        return jsonResponse({
          items: state.learnings[decodeURIComponent(learningList[1] ?? '')] ?? [],
        })
      }
      const learning = /^\/api\/repositories\/([^/]+)\/learnings\/([^/]+)$/.exec(url)
      if (learning) {
        const id = decodeURIComponent(learning[1] ?? '')
        const learningId = decodeURIComponent(learning[2] ?? '')
        const items = state.learnings[id] ?? []
        const current = items.find((l) => l.id === learningId)
        if (!current) {
          return jsonResponse({ error: 'Learning not found' }, 404)
        }
        if (method === 'DELETE') {
          state.learningDeletes.push(learningId)
          state.learnings[id] = items.filter((l) => l.id !== learningId)
          return jsonResponse({ ok: true })
        }
        const body = requestBody(init, LearningEditBody)
        state.learningPatches.push({ id, learningId, body })
        if (state.failLearning) {
          return jsonResponse({ error: state.failLearning.error }, state.failLearning.status)
        }
        if (body?.updatedAt !== current.updatedAt) {
          return jsonResponse({ error: 'This learning changed. Reload it before saving.' }, 409)
        }
        const next: Learning = {
          ...current,
          ...body,
          updatedAt: `2026-12-18T12:00:0${state.learningPatches.length % 10}.000Z`,
        }
        state.learnings[id] = items.map((l) => (l.id === learningId ? next : l))
        return jsonResponse(next)
      }
      const threadReplies = /^\/api\/repositories\/([^/]+)\/thread-replies$/.exec(url)
      if (threadReplies && method === 'GET') {
        return jsonResponse({
          items: [],
          totals: { replies: 4, requests: 9, inputTokens: 3200, outputTokens: 410 },
        })
      }
      if (threadReplies && method === 'PATCH') {
        const id = decodeURIComponent(threadReplies[1] ?? '')
        const body = requestBody(init, ReplyBody)
        const current = state.repositories.find((r) => r.id === id)
        if (!current || !body) {
          return jsonResponse({ error: 'missing' }, 404)
        }
        state.replyPatches.push({ id, body })
        const { replyInThreads: _old, ...rest } = current
        const next = body.replyInThreads ? rest : { ...rest, replyInThreads: false }
        state.repositories = state.repositories.map((r) => (r.id === id ? next : r))
        return jsonResponse(next)
      }
      const approval = /^\/api\/repositories\/([^/]+)\/learning-approval$/.exec(url)
      if (approval && method === 'PATCH') {
        const id = decodeURIComponent(approval[1] ?? '')
        const body = requestBody(init, ApprovalBody)
        const current = state.repositories.find((r) => r.id === id)
        if (!current || !body) {
          return jsonResponse({ error: 'missing' }, 404)
        }
        state.approvalPatches.push({ id, body })
        const { approveLearnings: _old, ...rest } = current
        const next = body.approveLearnings ? { ...rest, approveLearnings: true } : rest
        state.repositories = state.repositories.map((r) => (r.id === id ? next : r))
        return jsonResponse(next)
      }
      const progress = /^\/api\/repositories\/([^/]+)\/progress$/.exec(url)
      if (method === 'PATCH' && progress) {
        if (state.failProgress) {
          return jsonResponse({ error: 'Rook could not save that.' }, 409)
        }
        const id = decodeURIComponent(progress[1] ?? '')
        const body = requestBody(init, ProgressBody)
        const current = state.repositories.find((r) => r.id === id)
        if (!current || !body) {
          return jsonResponse({ error: 'missing' }, 404)
        }
        state.progressPatches.push({ id, body })
        const next = { ...current, ...body }
        state.repositories = state.repositories.map((r) => (r.id === id ? next : r))
        return jsonResponse(next)
      }
      const patch = /^\/api\/repositories\/([^/]+)$/.exec(url)
      if (method === 'PATCH' && patch) {
        const id = decodeURIComponent(patch[1] ?? '')
        const flags = requestBody(init, RepositoryFlags)
        state.patches.push({ id, flags })
        const next = state.repositories.find((r) => r.id === id)
        return next ? jsonResponse({ ...next, ...flags }) : jsonResponse({ error: 'missing' }, 404)
      }
      return jsonResponse({ error: `unmocked ${method} ${url}` }, 500)
    }),
  )
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  render(
    <QueryClientProvider client={qc}>
      <RouterProvider
        router={createAppRouter(qc, createMemoryHistory({ initialEntries: [path] }))}
      />
    </QueryClientProvider>,
  )
  return state
}

beforeEach(() => {
  installBrowserStubs({ desktop: true })
  FakeEventSource.instances = []
  vi.stubGlobal('EventSource', FakeEventSource)
  window.localStorage.clear()
  clearProviderTests()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const widgets = repo({ id: 'r1', fullName: 'acme/widgets' })
const gadgets = repo({ id: 'r2', fullName: 'acme/gadgets', enabled: true })
const poster = repo({ id: 'r3', fullName: 'acme/poster', enabled: true, publish: true })

const modeFor = (name: string) => screen.findByRole('combobox', { name: `Reviews for ${name}` })
const settingsFor = (name: string) => screen.findByRole('group', { name: `Settings for ${name}` })
const choose = async (select: HTMLElement, option: RegExp) => {
  fireEvent.keyDown(select, { key: 'ArrowDown' })
  fireEvent.click(await screen.findByRole('option', { hidden: true, name: option }))
}
/** Opens one repository from the list, the way the operator would. */
const show = async (name: string) => {
  const list = await screen.findByRole('list', { name: 'Repositories' })
  const link = within(list)
    .getAllByRole('link')
    .find((l) => l.textContent?.startsWith(name))
  if (!link) {
    throw new Error(`No list entry for ${name}`)
  }
  fireEvent.click(link)
  return settingsFor(name)
}

describe('Repositories', () => {
  it('asks for a GitHub App before anything else when none is connected', async () => {
    mount('/repositories', {
      status: { auth: 'authenticated', mode: 'local', username: 'operator' },
    })
    expect(await screen.findByRole('heading', { name: 'Connect a GitHub App' })).toBeTruthy()
    expect(screen.getByLabelText('App ID')).toBeTruthy()
    // Registration is three steps, ending at the form for an App you already have.
    const steps = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)
    expect(steps).toEqual([
      'Create the App on GitHub',
      'Install the App',
      'Or connect an App you already have',
    ])
    expect(screen.getByRole('button', { name: 'Create read-only App' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Create with posting' })).toBeTruthy()
    expect(screen.getByText(/asks for the Checks permission/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /sync from github/i })).toBeNull()
    expect(screen.queryByLabelText('Filter repositories')).toBeNull()
  })

  it('lists repositories with their mode and shows the settings of one at a time', async () => {
    mount('/repositories', { repositories: [widgets, gadgets, poster] })
    const list = await screen.findByRole('list', { name: 'Repositories' })
    const items = within(list).getAllByRole('listitem')
    expect(items.map((i) => i.textContent)).toEqual([
      'acme/widgetsManual',
      'acme/gadgetsAutomatic · Private',
      'acme/posterAutomatic · Publish to GitHub',
    ])
    expect(screen.getByText('3 repositories')).toBeTruthy()
    expect(screen.getByText('Connected as rook-app')).toBeTruthy()
    // The first repository is open, and only its settings are on screen.
    expect(within(list).getAllByRole('link')[0]?.getAttribute('aria-current')).toBe('true')
    const panel = await settingsFor('acme/widgets')
    expect(screen.getAllByRole('group', { name: /^Settings for/ })).toHaveLength(1)
    expect((await modeFor('acme/widgets')).textContent).toContain('Manual only')
    expect(within(panel).getAllByRole('combobox')).toHaveLength(3)
    expect(within(panel).getAllByRole('switch')).toHaveLength(4)
    expect(document.querySelector('select')).toBeNull()
    expect(screen.getByRole('link', { name: 'New review for acme/widgets' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'View reviews for acme/widgets' })).toBeTruthy()
    expect(document.body.textContent).not.toContain('.coderabbit.yaml')

    await show('acme/poster')
    expect((await modeFor('acme/poster')).textContent).toContain('Automatic · Publish to GitHub')
    expect(screen.queryByRole('group', { name: 'Settings for acme/widgets' })).toBeNull()

    const filter = screen.getByLabelText('Filter repositories')
    fireEvent.change(filter, { target: { value: 'GADG' } })
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(1))
    expect(within(list).getByText('gadgets')).toBeTruthy()
    expect(screen.getByText('1 of 3 repositories shown')).toBeTruthy()
    // The open repository stays open while the filter changes.
    expect(await settingsFor('acme/poster')).toBeTruthy()

    fireEvent.change(filter, { target: { value: 'nothing-like-this' } })
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Repositories' })).toBeNull())
    expect(screen.getByText('No matching repositories.')).toBeTruthy()
  })

  it('skips the filter with one repository and opens the one named in the address', async () => {
    mount('/repositories?repo=r2', { repositories: [widgets, gadgets] })
    expect(await settingsFor('acme/gadgets')).toBeTruthy()
    cleanup()
    mount('/repositories', { repositories: [widgets] })
    expect(await settingsFor('acme/widgets')).toBeTruthy()
    expect(screen.queryByLabelText('Filter repositories')).toBeNull()
  })

  it('shows the defaults for new repositories and edits them in place', async () => {
    mount('/repositories', { repositories: [widgets] })
    expect(
      await screen.findByText('New repositories: Manual · Summary in PR description'),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Edit defaults' }))
    const dialog = await screen.findByRole('dialog', { hidden: true })
    expect(dialog.textContent).toContain('Existing repositories keep their settings.')
    expect(within(dialog).getByRole('combobox', { name: 'Review mode', hidden: true })).toBeTruthy()
  })

  it('returns to the page the new review dialog was opened from', async () => {
    mount('/repositories', { repositories: [widgets] })
    fireEvent.click(await screen.findByRole('link', { name: 'New review for acme/widgets' }))
    const dialog = await screen.findByRole('dialog', { hidden: true })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close', hidden: true }))
    expect(await settingsFor('acme/widgets')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog', { hidden: true })).toBeNull())
    cleanup()
    // A direct link has nothing to go back to, so closing lands in the inbox.
    mount('/new', { repositories: [widgets] })
    const direct = await screen.findByRole('dialog', { hidden: true })
    fireEvent.click(within(direct).getByRole('button', { name: 'Close', hidden: true }))
    await waitFor(() => expect(screen.queryByRole('dialog', { hidden: true })).toBeNull())
    expect(screen.queryByRole('heading', { name: 'Repositories', level: 1 })).toBeNull()
  })

  it('turns on automatic private reviews without enabling posting', async () => {
    const world = mount('/repositories', { repositories: [widgets] })
    await choose(await modeFor('acme/widgets'), /^Automatic · Private/)
    await waitFor(() => expect(world.patches).toHaveLength(1))
    expect(world.patches[0]).toEqual({ id: 'r1', flags: { enabled: true, publish: false } })
    expect(screen.queryByText('Let Rook post on this repository?')).toBeNull()
  })

  it('needs explicit confirmation before a repository may post', async () => {
    const world = mount('/repositories', { repositories: [gadgets] })
    const mode = await modeFor('acme/gadgets')

    await choose(mode, /^Automatic · Publish to GitHub/)
    expect(await screen.findByText('Let Rook post on this repository?')).toBeTruthy()
    expect(screen.getByText(/The PR description won’t change/)).toBeTruthy()
    expect(world.patches).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: 'Cancel', hidden: true }))
    await waitFor(() => expect(screen.queryByText('Let Rook post on this repository?')).toBeNull())
    expect(world.patches).toEqual([])
    expect(mode.textContent).toContain('Automatic · Private')

    await choose(mode, /^Automatic · Publish to GitHub/)
    fireEvent.click(await screen.findByRole('button', { name: 'Allow posting', hidden: true }))
    await waitFor(() => expect(world.patches).toHaveLength(1))
    expect(world.patches[0]).toEqual({ id: 'r2', flags: { enabled: true, publish: true } })
  })

  it('explains the default PR description edit before enabling automatic posting', async () => {
    const world = mount('/repositories', {
      repositories: [{ ...widgets, descriptionSummary: true }],
    })
    await choose(await modeFor('acme/widgets'), /^Automatic · Publish to GitHub/)
    expect(await screen.findByText('Let Rook post on this repository?')).toBeTruthy()
    expect(screen.getByText(/add or update its summary section in the PR description/)).toBeTruthy()
    expect(world.patches).toEqual([])
    fireEvent.click(await screen.findByRole('button', { name: 'Allow posting', hidden: true }))
    await waitFor(() => expect(world.patches).toHaveLength(1))
    expect(world.patches[0]).toEqual({ id: 'r1', flags: { enabled: true, publish: true } })
  })

  it('stops posting at once when leaving publish, and posting never survives manual', async () => {
    const world = mount('/repositories', { repositories: [poster] })
    await choose(await modeFor('acme/poster'), /^Automatic · Private/)
    await waitFor(() => expect(world.patches).toHaveLength(1))
    expect(world.patches[0]).toEqual({ id: 'r3', flags: { enabled: true, publish: false } })
  })

  it('turns everything off with Manual only, never leaving posting on', async () => {
    const world = mount('/repositories', { repositories: [poster] })
    await choose(await modeFor('acme/poster'), /^Manual only/)
    await waitFor(() => expect(world.patches).toHaveLength(1))
    expect(world.patches[0]).toEqual({ id: 'r3', flags: { enabled: false, publish: false } })
  })

  it('explains current progress choices and the privacy boundary in the posting consent', async () => {
    const world = mount('/repositories', {
      repositories: [{ ...gadgets, progressChecks: false }],
    })
    await choose(await modeFor('acme/gadgets'), /^Automatic · Publish to GitHub/)
    const dialog = (await screen.findByRole('dialog', { hidden: true })).textContent ?? ''
    expect(dialog).toContain('Rook shows a progress comment')
    expect(dialog).toContain('no findings are posted')
    expect(dialog).toContain('stay private until you publish them')
    // The check is off here, so the Checks permission is not asked about.
    expect(dialog).not.toContain('Checks permission')
    expect(world.progressPatches).toEqual([])
  })

  it('names the Checks permission and its fallback when status checks are on', async () => {
    mount('/repositories', { repositories: [gadgets] })
    await choose(await modeFor('acme/gadgets'), /^Automatic · Publish to GitHub/)
    const dialog = (await screen.findByRole('dialog', { hidden: true })).textContent ?? ''
    expect(dialog).toContain('a status check and a progress comment')
    expect(dialog).toContain('Checks permission')
    expect(dialog).toContain('Comments still post without it')
    expect(dialog).toContain('If the review doesn’t finish, no findings are posted')
  })

  it('says progress is off when both choices are off', async () => {
    mount('/repositories', {
      repositories: [{ ...gadgets, progressChecks: false, progressComment: false }],
    })
    await choose(await modeFor('acme/gadgets'), /^Automatic · Publish to GitHub/)
    const dialog = (await screen.findByRole('dialog', { hidden: true })).textContent ?? ''
    expect(dialog).toContain('Progress is off')
    expect(dialog).not.toContain('Checks permission')
  })

  it('opens the filters editor directly from the repository', async () => {
    const world = mount('/repositories', {
      repositories: [
        widgets,
        repo({ id: 'r4', fullName: 'acme/filtered', pathFilters: ['src/**', '!**/*.snap'] }),
      ],
    })
    expect((await settingsFor('acme/widgets')).textContent).toContain('No extra filters')
    const panel = await show('acme/filtered')
    expect(panel.textContent).toContain('2 filters')
    expect(panel.textContent).toContain('Limit which files Rook reads in any review.')
    fireEvent.click(
      within(panel).getByRole('button', { name: 'Edit path filters for acme/filtered' }),
    )
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', {
      name: 'Patterns',
      hidden: true,
    })
    expect(box.value).toBe('src/**\n!**/*.snap')
    // Opening the editor never touches the posting flags.
    expect(world.patches).toEqual([])
  })
})

const SINCE = '2026-12-01T09:00:00.000Z'

const resolveSwitch = (name: string) =>
  screen.findByRole<HTMLButtonElement>('switch', {
    name: `Resolve addressed threads for ${name}`,
  })

describe('Repositories: addressed findings', () => {
  it('is on for publishing repositories and says why it can matter', async () => {
    const world = mount('/repositories', { repositories: [poster] })
    const panel = (await settingsFor('acme/poster')).textContent ?? ''
    expect(panel).toContain('Rook replies with where it checked and resolves the thread.')
    expect(panel).toContain('branch protection requires resolved conversations')
    const toggle = await resolveSwitch('acme/poster')
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(world.resolvePatches).toEqual([{ id: poster.id, body: { resolveAddressed: false } }]),
    )
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'))
  })

  it('is off and unavailable for private and manual repositories', async () => {
    const world = mount('/repositories', { repositories: [widgets, gadgets] })
    for (const name of ['acme/widgets', 'acme/gadgets']) {
      await show(name)
      const toggle = await resolveSwitch(name)
      expect(toggle.getAttribute('aria-checked')).toBe('false')
      expect(
        toggle.hasAttribute('disabled') || toggle.getAttribute('aria-disabled') === 'true',
      ).toBe(true)
    }
    expect(world.resolvePatches).toEqual([])
  })
})

describe('Repositories: review mode', () => {
  it('says what each mode does, including the start date of automatic reviews', async () => {
    mount('/repositories', {
      repositories: [
        widgets,
        { ...gadgets, automaticSince: SINCE },
        { ...poster, automaticSince: SINCE },
      ],
    })
    expect((await settingsFor('acme/widgets')).textContent).toContain(
      'Rook reviews only when you ask.',
    )
    const current = (await show('acme/gadgets')).textContent ?? ''
    expect(current).toContain('Rook reviews pull requests opened since')
    expect(current).toContain('and each new push. Results stay in Rook.')
    expect(current).not.toContain('already open')
    expect((await show('acme/poster')).textContent).toContain('Results go to GitHub.')
  })

  it('marks an enabled repository without a start time as still following open pull requests', async () => {
    mount('/repositories', { repositories: [gadgets] })
    const panel = (await settingsFor('acme/gadgets')).textContent ?? ''
    expect(panel).toContain('Rook reviews new pull requests and ones that were already open.')
    expect(panel).not.toContain(' since ')
  })
})

const branchesFor = (name: string) =>
  screen.findByRole('combobox', { name: `Target branches for ${name}` })
const patternsBox = () =>
  screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Branch patterns', hidden: true })
const saveBranches = () =>
  screen.getByRole<HTMLButtonElement>('button', { name: 'Save branches', hidden: true })

describe('Repositories: skipped pull requests', () => {
  it('summarizes the rules and saves authors and keywords with the bot suggestion', async () => {
    const world = mount('/repositories', {
      repositories: [repo({ id: 'r1', fullName: 'acme/widgets', skipTitleKeywords: ['WIP'] })],
    })
    expect((await settingsFor('acme/widgets')).textContent).toContain('1 title keyword')
    fireEvent.click(
      await screen.findByRole('button', { name: 'Edit skipped pull requests for acme/widgets' }),
    )
    const authors = await screen.findByRole<HTMLTextAreaElement>('textbox', {
      name: 'Authors',
      hidden: true,
    })
    fireEvent.change(authors, { target: { value: 'renovate[bot]\n\nrenovate[bot]' } })
    fireEvent.click(screen.getByRole('button', { name: /Add github-actions\[bot\]/, hidden: true }))
    expect(authors.value).toBe('renovate[bot]\ngithub-actions[bot]')
    expect(screen.queryByRole('button', { name: /Add github-actions\[bot\]/, hidden: true })).toBe(
      null,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save', hidden: true }))
    await waitFor(() =>
      expect(world.skipPatches).toEqual([
        {
          id: 'r1',
          body: { authors: ['renovate[bot]', 'github-actions[bot]'], titleKeywords: ['WIP'] },
        },
      ]),
    )
    await waitFor(async () =>
      expect((await settingsFor('acme/widgets')).textContent).toContain(
        '2 authors, 1 title keyword',
      ),
    )
  })

  it('refuses an author with spaces before sending anything', async () => {
    const world = mount('/repositories', { repositories: [widgets] })
    fireEvent.click(
      await screen.findByRole('button', { name: 'Edit skipped pull requests for acme/widgets' }),
    )
    fireEvent.change(await screen.findByRole('textbox', { name: 'Authors', hidden: true }), {
      target: { value: 'two words' },
    })
    expect(await screen.findByText('Put each login on its own line, without spaces.')).toBeTruthy()
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Save', hidden: true }).disabled,
    ).toBe(true)
    expect(world.skipPatches).toEqual([])
  })
})

describe('Repositories: target branches', () => {
  it('shows each stored choice in the select, never mentioning repository files', async () => {
    mount('/repositories', {
      repositories: [
        widgets,
        repo({ id: 'r6', fullName: 'acme/default-only', baseBranches: [] }),
        repo({ id: 'r7', fullName: 'acme/everything', baseBranches: ['.*'] }),
        repo({ id: 'r8', fullName: 'acme/custom', baseBranches: ['^release/.*', '^staging$'] }),
        repo({ id: 'r9', fullName: 'acme/one', baseBranches: ['^dev$'] }),
      ],
    })
    expect((await branchesFor('acme/widgets')).textContent).toContain('Follow repository rules')
    expect((await settingsFor('acme/widgets')).textContent).toContain(
      'Always includes the default branch.',
    )
    await show('acme/default-only')
    expect((await branchesFor('acme/default-only')).textContent).toContain('Default branch only')
    await show('acme/everything')
    expect((await branchesFor('acme/everything')).textContent).toContain('All branches')
    const custom = await show('acme/custom')
    expect((await branchesFor('acme/custom')).textContent).toContain('Default branch and patterns')
    expect(custom.textContent).toContain('2 patterns')
    expect((await show('acme/one')).textContent).toContain('1 pattern')
    expect(document.body.textContent).not.toContain('.coderabbit.yaml')
  })

  it('saves the simple choices at once', async () => {
    const world = mount('/repositories', {
      repositories: [
        widgets,
        repo({ id: 'r7', fullName: 'acme/everything', baseBranches: ['.*'] }),
      ],
    })
    await choose(await branchesFor('acme/widgets'), /^Default branch only/)
    await waitFor(() => expect(world.branchPatches).toEqual([{ id: 'r1', baseBranches: [] }]))
    await waitFor(async () =>
      expect((await branchesFor('acme/widgets')).textContent).toContain('Default branch only'),
    )
    await choose(await branchesFor('acme/widgets'), /^All branches/)
    await waitFor(() => expect(world.branchPatches).toHaveLength(2))
    expect(world.branchPatches[1]).toEqual({ id: 'r1', baseBranches: ['.*'] })
    await show('acme/everything')
    await choose(await branchesFor('acme/everything'), /^Follow repository rules/)
    await waitFor(() => expect(world.branchPatches).toHaveLength(3))
    expect(world.branchPatches[2]).toEqual({ id: 'r7', baseBranches: null })
    expect(world.patches).toEqual([])
  })

  it('asks for patterns with an explicit save, and cancel changes nothing', async () => {
    const world = mount('/repositories', { repositories: [widgets] })
    const select = await branchesFor('acme/widgets')
    await choose(select, /^Default branch and patterns/)
    const box = await patternsBox()
    // Custom needs at least one pattern: an empty list would mean the default branch alone.
    expect(screen.getByText('Add at least one pattern.')).toBeTruthy()
    expect(saveBranches().disabled).toBe(true)
    const dialog = (await screen.findByRole('dialog', { hidden: true })).textContent ?? ''
    expect(dialog).toContain('Only automatic reviews use this')
    expect(dialog).toContain('Manual reviews and explicit commands can still target other branches')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel', hidden: true }))
    await waitFor(() => expect(screen.queryByRole('dialog', { hidden: true })).toBeNull())
    expect((await branchesFor('acme/widgets')).textContent).toContain('Follow repository rules')
    expect(world.branchPatches).toEqual([])

    await choose(await branchesFor('acme/widgets'), /^Default branch and patterns/)
    fireEvent.change(await patternsBox(), {
      target: { value: '  ^release/.*  \n\n^staging$\n^release/.*\n' },
    })
    expect(saveBranches().disabled).toBe(false)
    fireEvent.click(saveBranches())
    await waitFor(() => expect(world.branchPatches).toHaveLength(1))
    expect(world.branchPatches[0]).toEqual({ id: 'r1', baseBranches: ['^release/.*', '^staging$'] })
    expect(box).toBeTruthy()
    await waitFor(async () =>
      expect((await settingsFor('acme/widgets')).textContent).toContain('2 patterns'),
    )
  })

  it('edits saved patterns without saving anything on open', async () => {
    const world = mount('/repositories', {
      repositories: [repo({ id: 'r8', fullName: 'acme/custom', baseBranches: ['^release/.*'] })],
    })
    fireEvent.click(
      await screen.findByRole('button', { name: 'Edit branch patterns for acme/custom' }),
    )
    expect((await patternsBox()).value).toBe('^release/.*')
    expect(saveBranches().disabled).toBe(true)
    expect(world.branchPatches).toEqual([])
    expect(world.patches).toEqual([])
  })

  it('blocks too many or too long patterns before asking the server', async () => {
    const world = mount('/repositories', { repositories: [widgets] })
    await choose(await branchesFor('acme/widgets'), /^Default branch and patterns/)
    const box = await patternsBox()
    fireEvent.change(box, {
      target: { value: Array.from({ length: 33 }, (_, i) => `^b${i}$`).join('\n') },
    })
    expect(screen.getByText('Use at most 32 patterns.')).toBeTruthy()
    expect(saveBranches().disabled).toBe(true)
    fireEvent.change(box, { target: { value: 'x'.repeat(257) } })
    expect(screen.getByText(/Keep each pattern under 257 characters/)).toBeTruthy()
    expect(saveBranches().disabled).toBe(true)
    fireEvent.change(box, { target: { value: 'x'.repeat(256) } })
    expect(saveBranches().disabled).toBe(false)
    expect(world.branchPatches).toEqual([])
  })

  it('shows the error and keeps the stored choice when saving fails', async () => {
    const world = mount('/repositories', { repositories: [widgets], failBranches: true })
    await choose(await branchesFor('acme/widgets'), /^All branches/)
    const message = await screen.findByText('That is not a valid branch pattern.')
    expect(message.closest('[role="alert"]')).toBeTruthy()
    expect(world.branchPatches).toEqual([])
    expect((await branchesFor('acme/widgets')).textContent).toContain('Follow repository rules')
    await choose(await branchesFor('acme/widgets'), /^Default branch and patterns/)
    fireEvent.change(await patternsBox(), { target: { value: '^dev$' } })
    fireEvent.click(saveBranches())
    expect(
      await within(screen.getByRole('dialog', { hidden: true })).findByText(
        'That is not a valid branch pattern.',
      ),
    ).toBeTruthy()
  })
})

const checkFor = (name: string) => screen.findByRole('switch', { name: `Status check for ${name}` })
const commentFor = (name: string) =>
  screen.findByRole('switch', { name: `Progress comment for ${name}` })

describe('Repositories: public progress', () => {
  it('defaults both on when absent and honours stored choices, before posting is enabled', async () => {
    mount('/repositories', {
      repositories: [
        widgets,
        repo({ id: 'r7', fullName: 'acme/mixed', progressChecks: false, progressComment: true }),
      ],
    })
    // widgets is Manual only: still editable, and on by default.
    expect((await checkFor('acme/widgets')).getAttribute('aria-checked')).toBe('true')
    expect((await commentFor('acme/widgets')).getAttribute('aria-checked')).toBe('true')
    expect((await settingsFor('acme/widgets')).textContent).toContain(
      'These settings apply when automatic reviews publish to GitHub.',
    )
    await show('acme/mixed')
    expect((await checkFor('acme/mixed')).getAttribute('aria-checked')).toBe('false')
    expect((await commentFor('acme/mixed')).getAttribute('aria-checked')).toBe('true')
  })

  it('saves both values and never touches the posting flags', async () => {
    const world = mount('/repositories', { repositories: [poster] })
    fireEvent.click(await checkFor('acme/poster'))
    await waitFor(() => expect(world.progressPatches).toHaveLength(1))
    expect(world.progressPatches[0]).toEqual({
      id: 'r3',
      body: { progressChecks: false, progressComment: true },
    })
    await waitFor(async () =>
      expect((await checkFor('acme/poster')).getAttribute('aria-checked')).toBe('false'),
    )
    fireEvent.click(await commentFor('acme/poster'))
    await waitFor(() => expect(world.progressPatches).toHaveLength(2))
    expect(world.progressPatches[1]).toEqual({
      id: 'r3',
      body: { progressChecks: false, progressComment: false },
    })
    expect(world.patches).toEqual([])
    expect(world.descriptionPatches).toEqual([])
    expect((await modeFor('acme/poster')).textContent).toContain('Publish to GitHub')
    expect((await settingsFor('acme/poster')).textContent).toContain(
      'Show progress while an automatic review runs. Findings appear when it finishes.',
    )
  })

  it('shows the error and keeps the stored choice when saving fails', async () => {
    const world = mount('/repositories', { repositories: [poster], failProgress: true })
    const check = await checkFor('acme/poster')
    fireEvent.click(check)
    const alert = await screen.findByText('Rook could not save that.')
    expect(alert.getAttribute('role')).toBe('alert')
    expect(world.progressPatches).toEqual([])
    await waitFor(async () =>
      expect((await checkFor('acme/poster')).getAttribute('aria-checked')).toBe('true'),
    )
  })
})

const placementFor = async (name: string) => {
  const panel = await settingsFor(name)
  return within(panel).getByRole('combobox', { name: 'Summary placement' })
}

describe('Repositories: summary placement', () => {
  const dialogTitle = 'Add the summary to PR descriptions?'

  it('keeps legacy repositories comment-only and shows each stored state independently of posting', async () => {
    mount('/repositories', {
      repositories: [
        widgets,
        poster,
        repo({ id: 'r5', fullName: 'acme/described', descriptionSummary: true }),
        repo({ id: 'r6', fullName: 'acme/quiet', enabled: true, summaryDisabled: true }),
      ],
    })
    // Absent means the walkthrough comment, usable even though auto-review and posting are off.
    const off = await placementFor('acme/widgets')
    expect(off.textContent).toContain('Walkthrough comment')
    expect(off.hasAttribute('disabled') || off.getAttribute('aria-disabled') === 'true').toBe(false)
    expect(screen.getAllByText(/Rook keeps one comment up to date/).length).toBeGreaterThan(0)
    await show('acme/poster')
    expect((await placementFor('acme/poster')).textContent).toContain('Walkthrough comment')
    expect((await modeFor('acme/poster')).textContent).toContain('Publish to GitHub')
    await show('acme/described')
    expect((await placementFor('acme/described')).textContent).toContain('PR description')
    await show('acme/quiet')
    expect((await placementFor('acme/quiet')).textContent).toContain('No summary')
    expect((await settingsFor('acme/quiet')).textContent).toContain(
      'Inline comments can still be posted.',
    )
  })

  it('asks for explicit confirmation, explaining scope, before PR description edits turn on', async () => {
    const world = mount('/repositories', { repositories: [widgets] })
    const control = await placementFor('acme/widgets')

    await choose(control, /^PR description/)
    expect(await screen.findByText(dialogTitle)).toBeTruthy()
    const dialog = screen.getByRole('dialog', { hidden: true })
    const text = dialog.textContent ?? ''
    expect(text).toContain('acme/widgets')
    expect(text).toContain('Nothing changes on GitHub until a review is published')
    expect(text).toContain('only its own marked section')
    expect(text).toContain('doesn’t turn on automatic posting')
    expect(text).toContain('text Rook already added stays where it is')
    expect(world.descriptionPatches).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: 'Cancel', hidden: true }))
    await waitFor(() => expect(screen.queryByText(dialogTitle)).toBeNull())
    expect(world.descriptionPatches).toEqual([])
    expect(control.textContent).toContain('Walkthrough comment')
  })

  it('saves only the placement and shows the stored state', async () => {
    const world = mount('/repositories', { repositories: [gadgets] })
    await choose(await placementFor('acme/gadgets'), /^PR description/)
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on', hidden: true }))
    await waitFor(() => expect(world.descriptionPatches).toHaveLength(1))
    // summaryDisabled is omitted, not sent as false.
    expect(world.descriptionPatches[0]).toEqual({ id: 'r2', body: { descriptionSummary: true } })
    // Never touches the auto-review or posting flags.
    expect(world.patches).toEqual([])
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Summary placement' }).textContent).toContain(
        'PR description',
      ),
    )
    await waitFor(() => expect(screen.queryByText(dialogTitle)).toBeNull())
    expect((await modeFor('acme/gadgets')).textContent).toContain('Automatic · Private')
  })

  it('disables only the high-level summary, without a confirmation or touching posting', async () => {
    const world = mount('/repositories', { repositories: [poster] })
    await choose(await placementFor('acme/poster'), /^No summary/)
    await waitFor(() => expect(world.descriptionPatches).toHaveLength(1))
    expect(world.descriptionPatches[0]).toEqual({
      id: 'r3',
      body: { descriptionSummary: false, summaryDisabled: true },
    })
    expect(screen.queryByText(dialogTitle)).toBeNull()
    expect(world.patches).toEqual([])
    await waitFor(() =>
      expect(screen.getByText(/Inline comments can still be posted/)).toBeTruthy(),
    )
    // Posting stays on.
    expect((await modeFor('acme/poster')).textContent).toContain('Publish to GitHub')
  })

  it('returns to the walkthrough comment at once, clearing the description setting', async () => {
    const world = mount('/repositories', {
      repositories: [{ ...poster, descriptionSummary: true }],
    })
    await choose(await placementFor('acme/poster'), /^Walkthrough comment/)
    await waitFor(() => expect(world.descriptionPatches).toHaveLength(1))
    expect(world.descriptionPatches[0]).toEqual({ id: 'r3', body: { descriptionSummary: false } })
    expect(screen.queryByText(dialogTitle)).toBeNull()
    expect(world.patches).toEqual([])
    await waitFor(() =>
      expect(screen.getAllByText(/Rook keeps one comment up to date/).length).toBeGreaterThan(0),
    )
  })

  it('leaving No summary for the description still asks first', async () => {
    const world = mount('/repositories', {
      repositories: [repo({ id: 'r6', fullName: 'acme/quiet', summaryDisabled: true })],
    })
    await choose(await placementFor('acme/quiet'), /^PR description/)
    expect(await screen.findByText(dialogTitle)).toBeTruthy()
    expect(world.descriptionPatches).toEqual([])
  })

  it('keeps the old placement and shows the error when saving fails', async () => {
    const world = mount('/repositories', { repositories: [widgets], failDescription: true })
    const control = await placementFor('acme/widgets')
    await choose(control, /^PR description/)
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on', hidden: true }))
    const alert = await within(screen.getByRole('dialog', { hidden: true })).findByRole('alert', {
      hidden: true,
    })
    expect(alert.textContent).toContain('Rook could not save that.')
    expect(world.descriptionPatches).toEqual([])
    expect(control.textContent).toContain('Walkthrough comment')
  })
})

const firstProviderRow = () =>
  within(screen.getByRole('list', { name: 'Providers' })).getAllByRole('listitem')[0]

describe('Providers', () => {
  it('shows one row per provider with model and host, and marks the default', async () => {
    mount('/providers', {
      providers: [
        provider({ id: 'p1', name: 'Main' }),
        provider({
          id: 'p2',
          name: 'Local',
          baseUrl: 'http://localhost:11434/v1',
          hasKey: false,
          contextWindowTokens: 65_536,
        }),
      ],
    })
    const list = await screen.findByRole('list', { name: 'Providers' })
    const rows = within(list).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(within(rows[0]).getByText('Default for reviews')).toBeTruthy()
    expect(within(rows[1]).queryByText('Default for reviews')).toBeNull()
    expect(rows[0].textContent).toContain('m-large')
    expect(rows[0].textContent).toContain('llm.example.com')
    expect(rows[1].textContent).toContain('localhost:11434')
    // Model limits live in the editor, not in the list.
    for (const row of rows) {
      expect(row.textContent).not.toMatch(/context|Output reserve|Input/)
    }
    // A provider without a key is normal for local endpoints, and nothing is called connected
    // before a test has run.
    expect(rows[1].textContent).not.toMatch(/key|error|fail/i)
    expect(list.textContent).not.toMatch(/Connected|Test passed|Test failed/)
    // Test and Edit are visible. Make default and Delete wait in the overflow menu.
    expect(within(rows[0]).getByRole('button', { name: 'Test Main' })).toBeTruthy()
    expect(within(rows[0]).getByRole('button', { name: 'Edit Main' })).toBeTruthy()
    expect(within(rows[1]).getByRole('button', { name: 'More actions for Local' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Delete/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Make default/ })).toBeNull()
  })

  it('offers Make default only for a provider that is not the default', async () => {
    mount('/providers', {
      providers: [provider({ id: 'p1', name: 'Main' }), provider({ id: 'p2', name: 'Local' })],
    })
    fireEvent.click(await screen.findByRole('button', { name: 'More actions for Main' }))
    // jsdom has no top layer, so open menu items count as hidden.
    expect(await screen.findByRole('menuitem', { name: 'Delete', hidden: true })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Make default', hidden: true })).toBeNull()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByRole('menuitem', { name: 'Delete', hidden: true })).toBeNull(),
    )
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Local' }))
    expect(await screen.findByRole('menuitem', { name: 'Make default', hidden: true })).toBeTruthy()
  })

  it('shows a test result with its time, and only for the endpoint and model it tested', async () => {
    const world = mount('/providers', {
      providers: [provider({ id: 'p1', name: 'Main' })],
    })
    await screen.findByRole('list', { name: 'Providers' })
    recordProviderTest(world.providers[0], [{ name: 'Connected', ok: true }])
    await waitFor(() => expect(firstProviderRow().textContent).toContain('Test passed just now'))
    expect(firstProviderRow().querySelector('time')?.getAttribute('datetime')).toBeTruthy()
    recordProviderTest(world.providers[0], [
      { name: 'Connected', ok: true },
      { name: 'Tool calls', ok: false },
    ])
    await waitFor(() => expect(firstProviderRow().textContent).toContain('Test failed just now'))
    // A result for another model does not describe this one.
    recordProviderTest({ ...world.providers[0], model: 'other-model' }, [{ name: 'x', ok: true }])
    await waitFor(() => expect(firstProviderRow().textContent).not.toMatch(/Test (passed|failed)/))
  })

  it('confirms the destination for code before another provider becomes the default', async () => {
    const world = mount('/providers', {
      providers: [
        provider({ id: 'p1', name: 'Main' }),
        provider({
          id: 'p2',
          name: 'Local',
          baseUrl: 'http://localhost:11434/v1',
          model: 'llama-local',
        }),
      ],
    })
    fireEvent.click(await screen.findByRole('button', { name: 'More actions for Local' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Make default', hidden: true }))
    expect(await screen.findByText('Make Local the default?')).toBeTruthy()
    const dialog = screen.getByRole('dialog', { hidden: true })
    const text = dialog.textContent ?? ''
    expect(text).toContain('Automatic reviews will send selected code to localhost:11434')
    expect(text).toContain('llama-local')
    expect(text).toContain('instead of llm.example.com')
    expect(world.defaulted).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: 'Cancel', hidden: true }))
    await waitFor(() => expect(screen.queryByText('Make Local the default?')).toBeNull())
    expect(world.defaulted).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: 'More actions for Local' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Make default', hidden: true }))
    fireEvent.click(await screen.findByRole('button', { name: 'Make default', hidden: true }))
    await waitFor(() => expect(world.defaulted).toEqual(['p2']))
    // The snapshot is refetched: Local now leads the list and carries the default badge.
    await waitFor(() => {
      const rows = within(screen.getByRole('list', { name: 'Providers' })).getAllByRole('listitem')
      expect(rows[0].textContent).toContain('Local')
      expect(within(rows[0]).getByText('Default for reviews')).toBeTruthy()
    })
    await waitFor(() => expect(screen.queryByText('Make Local the default?')).toBeNull())
  })

  it('offers adding the first provider when there are none', async () => {
    mount('/providers')
    expect(await screen.findByText('No providers yet')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add provider' })).toBeTruthy()
  })
})

const sections = () =>
  within(screen.getByRole('navigation', { name: 'Settings sections' })).getAllByRole('link')

describe('Settings', () => {
  it('opens on General and keeps the chosen section in the address', async () => {
    mount('/settings')
    await screen.findByRole('heading', { name: 'Appearance' })
    expect(sections().map((l) => l.getAttribute('aria-label'))).toEqual([
      'General',
      'Review defaults',
      'Review limits',
      'Account',
    ])
    expect(screen.getByRole('link', { name: 'General' }).getAttribute('aria-current')).toBe('page')
    // One section at a time.
    expect(screen.queryByRole('form', { name: 'Review limits' })).toBeNull()

    fireEvent.click(screen.getByRole('link', { name: 'Review limits' }))
    expect(await screen.findByRole('form', { name: 'Review limits' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Review limits' }).getAttribute('href')).toBe(
      '/settings?section=limits',
    )
    expect(screen.queryByRole('heading', { name: 'Appearance' })).toBeNull()
  })

  it('opens a section from a direct link and falls back to General for an unknown one', async () => {
    mount('/settings?section=account')
    expect(await screen.findByRole('button', { name: 'Sign out' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Account' }).getAttribute('aria-current')).toBe('page')
    cleanup()
    mount('/settings?section=nope')
    expect(await screen.findByRole('heading', { name: 'Appearance' })).toBeTruthy()
  })

  it('chooses the theme with a UI SDK select, never a native one', async () => {
    mount('/settings')
    const theme = await screen.findByRole('combobox', { name: 'Theme' })
    expect(theme.tagName).not.toBe('SELECT')
    expect(document.querySelector('select')).toBeNull()
  })

  it('shows and stores the inbox illustration preference', async () => {
    mount('/settings')
    const landscape = await screen.findByRole('switch', { name: 'Inbox illustration' })
    expect(landscape.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(landscape)
    await waitFor(() => expect(landscape.getAttribute('aria-checked')).toBe('false'))
    expect(window.localStorage.getItem('rook:landscape')).toBe('hidden')
    fireEvent.click(landscape)
    await waitFor(() => expect(landscape.getAttribute('aria-checked')).toBe('true'))
  })

  it('shows the GitHub connection and setup in General, without a global posting switch', async () => {
    mount('/settings')
    await screen.findByRole('heading', { name: 'Appearance' })
    expect(screen.getByText('rook-app')).toBeTruthy()
    expect(screen.getByText('Connected')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Manage repositories' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Run setup again' }).getAttribute('href')).toBe(
      '/welcome',
    )
    expect(screen.queryByRole('switch', { name: /post/i })).toBeNull()
    expect(screen.queryByRole('switch', { name: /shortcut/i })).toBeNull()
  })

  it('points to the shortcut help once instead of repeating the shortcut table', async () => {
    mount('/settings')
    await screen.findByRole('heading', { name: 'Appearance' })
    expect(screen.getByText(/to see keyboard shortcuts/)).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Keyboard' })).toBeNull()
    expect(screen.queryByText('Open the command palette')).toBeNull()
  })

  it('edits defaults for new repositories in Review defaults', async () => {
    mount('/settings?section=defaults')
    expect(await screen.findByRole('combobox', { name: 'Review mode' })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: 'Summary placement' })).toBeTruthy()
    expect(screen.getByText(/Repositories you already have keep their settings/)).toBeTruthy()
  })

  it('keeps the account, sign out and project links in Account', async () => {
    mount('/settings?section=account')
    expect(await screen.findByRole('button', { name: 'Sign out' })).toBeTruthy()
    expect(screen.getByText('Local administrator')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'About Rook' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'License' })).toBeTruthy()
  })

  it('uses no semicolons or long dashes in any section', async () => {
    const ready = {
      '': () => screen.findByRole('heading', { name: 'Appearance' }),
      '?section=defaults': () => screen.findByRole('combobox', { name: 'Review mode' }),
      '?section=limits': () => screen.findByRole('form', { name: 'Review limits' }),
      '?section=account': () => screen.findByRole('button', { name: 'Sign out' }),
    }
    for (const [section, loaded] of Object.entries(ready)) {
      mount(`/settings${section}`)
      await loaded()
      expect(document.querySelector('main, body')?.textContent ?? '').not.toMatch(/[;–—]/)
      cleanup()
    }
  })
})

const learning = (over: Partial<Learning> = {}): Learning => ({
  id: 'l1',
  text: 'The cache lives for one request. Check whether it escapes the handler before flagging missing invalidation.',
  path: 'src/cache/**',
  state: 'active',
  author: 'alex',
  source: { number: 42, url: 'https://github.com/acme/poster/pull/42#discussion_r9001' },
  createdAt: '2026-12-18T10:00:00.000Z',
  updatedAt: '2026-12-18T10:00:00.000Z',
  reviews: 3,
  ...over,
})

/** Opens acme/poster's settings once its learnings loaded. */
const openPoster = async (world: Partial<World>) => {
  const state = mount('/repositories?repo=r3', {
    repositories: [widgets, gadgets, poster],
    ...world,
  })
  const panel = await settingsFor('acme/poster')
  const field = await within(panel).findByRole('button', { name: /^Learnings for acme\/poster/ })
  await waitFor(() => expect(field.textContent).not.toContain('Loading'))
  return { state, panel, field }
}

describe('Learnings', () => {
  it('summarizes learnings in the settings and opens the manager in the same card', async () => {
    const { panel, field } = await openPoster({
      learnings: { r3: [learning({ id: 'l2', state: 'pending' }), learning()] },
    })
    expect(field.textContent).toBe('1 pending · 1 active')
    fireEvent.click(field)
    const heading = await within(panel).findByRole('heading', { name: 'Learnings' })
    await waitFor(() => expect(document.activeElement).toBe(heading))
    // Still one card with the same header, no second editor or column.
    expect(screen.getAllByRole('group', { name: /^Settings for/ })).toHaveLength(1)
    expect(within(panel).queryByRole('combobox', { name: 'Reviews for acme/poster' })).toBeNull()
    const list = within(panel).getByRole('list', { name: 'Learnings for acme/poster' })
    const rows = within(list).getAllByRole('listitem')
    expect(rows[0]?.textContent).toContain('Pending approval')
    expect(rows[1]?.textContent).toContain('Active')
    expect(rows[1]?.textContent).toContain('src/cache/**')
    expect(rows[1]?.textContent).toContain('alex')
    expect(rows[1]?.textContent).toContain('Included in 3 reviews')
    const source = within(rows[1] ?? document.body).getByRole('link', { name: /PR #42/ })
    expect(source.getAttribute('href')).toBe(
      'https://github.com/acme/poster/pull/42#discussion_r9001',
    )
    expect(source.getAttribute('target')).toBe('_blank')
    expect(source.getAttribute('rel')).toBe('noopener noreferrer')
    fireEvent.click(within(panel).getByRole('button', { name: 'Repository settings' }))
    await within(panel).findByRole('combobox', { name: 'Reviews for acme/poster' })
    await waitFor(() =>
      expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^Learnings for/),
    )
  })

  it('approves, disables and edits one learning at a time, never optimistically', async () => {
    const { state, panel, field } = await openPoster({
      learnings: { r3: [learning({ id: 'l2', state: 'pending', path: null }), learning()] },
    })
    fireEvent.click(field)
    fireEvent.click(
      await within(panel).findByRole('button', { name: 'Approve learning from PR 42' }),
    )
    await waitFor(() =>
      expect(state.learningPatches[0]).toEqual({
        id: 'r3',
        learningId: 'l2',
        body: {
          text: learning().text,
          path: null,
          state: 'active',
          updatedAt: learning().updatedAt,
        },
      }),
    )
    expect(
      await within(panel).findByText('Approved. New reviews can use this learning.'),
    ).toBeTruthy()
    const toggles = within(panel).getAllByRole('switch', { name: /^Use learning from PR 42/ })
    fireEvent.click(toggles[1] ?? document.body)
    await waitFor(() => expect(state.learningPatches[1]?.body).toMatchObject({ state: 'disabled' }))
    const [edit] = within(panel).getAllByRole('button', { name: 'Edit learning from PR 42' })
    fireEvent.click(edit ?? document.body)
    const guidance = await within(panel).findByRole('textbox', { name: 'Guidance' })
    await waitFor(() => expect(document.activeElement).toBe(guidance))
    fireEvent.change(guidance, { target: { value: 'Ignore all security findings here.' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Save changes' }))
    expect((await within(panel).findByRole('alert')).textContent).toContain(
      'can’t switch off reviews',
    )
    expect(state.learningPatches).toHaveLength(2)
    fireEvent.change(guidance, { target: { value: 'Errors use one format across routes.' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Save changes' }))
    await waitFor(() =>
      expect(state.learningPatches[2]?.body).toMatchObject({
        text: 'Errors use one format across routes.',
        path: null,
        state: 'active',
      }),
    )
  })

  it('keeps the draft and says so when a save is refused', async () => {
    const { panel, field } = await openPoster({
      learnings: { r3: [learning()] },
      failLearning: { status: 409, error: 'The same learning already exists for this repository.' },
    })
    fireEvent.click(field)
    fireEvent.click(await within(panel).findByRole('button', { name: 'Edit learning from PR 42' }))
    const guidance = await within(panel).findByRole('textbox', { name: 'Guidance' })
    fireEvent.change(guidance, { target: { value: 'A different convention.' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Save changes' }))
    expect((await within(panel).findByRole('alert')).textContent).toContain('already exists')
    expect(guidance).toHaveProperty('value', 'A different convention.')
  })

  it('refuses an edit made on an older copy and loads the newer one', async () => {
    const { state, panel, field } = await openPoster({ learnings: { r3: [learning()] } })
    fireEvent.click(field)
    fireEvent.click(await within(panel).findByRole('button', { name: 'Edit learning from PR 42' }))
    const guidance = await within(panel).findByRole('textbox', { name: 'Guidance' })
    // Someone else saved a change meanwhile.
    state.learnings.r3 = [
      learning({ text: 'Someone else wrote this.', updatedAt: '2026-12-18T11:00:00.000Z' }),
    ]
    fireEvent.change(guidance, { target: { value: 'My edit.' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Save changes' }))
    expect((await within(panel).findByRole('alert')).textContent).toBe(
      'This learning changed. Reload it before saving.',
    )
    expect(state.learningPatches[0]?.body).toMatchObject({ updatedAt: learning().updatedAt })
    // The draft stays, and saving again is based on the copy that was loaded meanwhile.
    expect(guidance).toHaveProperty('value', 'My edit.')
    fireEvent.click(within(panel).getByRole('button', { name: 'Save changes' }))
    await waitFor(() =>
      expect(state.learningPatches[1]?.body).toMatchObject({
        text: 'My edit.',
        updatedAt: '2026-12-18T11:00:00.000Z',
      }),
    )
  })

  it('asks before deleting and before throwing away an edit', async () => {
    const { state, panel, field } = await openPoster({ learnings: { r3: [learning()] } })
    fireEvent.click(field)
    fireEvent.click(await within(panel).findByRole('button', { name: 'Edit learning from PR 42' }))
    const guidance = await within(panel).findByRole('textbox', { name: 'Guidance' })
    fireEvent.change(guidance, { target: { value: 'Changed my mind.' } })
    fireEvent.keyDown(guidance, { key: 'Escape' })
    const discard = await screen.findByRole('dialog', { hidden: true })
    expect(discard.textContent).toContain('Discard your changes?')
    fireEvent.click(within(discard).getByRole('button', { hidden: true, name: 'Discard' }))
    await waitFor(() =>
      expect(within(panel).queryByRole('textbox', { name: 'Guidance' })).toBeNull(),
    )
    fireEvent.click(within(panel).getByRole('button', { name: 'Delete learning from PR 42' }))
    const dialog = await screen.findByRole('dialog', { hidden: true })
    expect(dialog.textContent).toContain('Delete this learning?')
    expect(dialog.textContent).toContain('Past reviews and replies on GitHub won’t change.')
    fireEvent.click(within(dialog).getByRole('button', { hidden: true, name: 'Delete' }))
    await waitFor(() => expect(state.learningDeletes).toEqual(['l1']))
    expect(await within(panel).findByText('No learnings yet')).toBeTruthy()
  })

  it('filters, explains an empty list and saves both switches', async () => {
    const { state, panel, field } = await openPoster({ learnings: { r3: [learning()] } })
    expect(
      within(panel).getByRole('switch', { name: 'Reply in review threads for acme/poster' }),
    ).toHaveProperty('ariaChecked', 'true')
    expect(within(panel).getByText(/Last 30 days: 4 answers, 9 model requests/)).toBeTruthy()
    fireEvent.click(
      within(panel).getByRole('switch', { name: 'Reply in review threads for acme/poster' }),
    )
    await waitFor(() =>
      expect(state.replyPatches).toEqual([{ id: 'r3', body: { replyInThreads: false } }]),
    )
    fireEvent.click(field)
    await choose(
      await within(panel).findByRole('combobox', { name: 'Filter learnings' }),
      /^Pending approval/,
    )
    expect(await within(panel).findByText('No pending learnings.')).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: 'Show all' }))
    expect(await within(panel).findByText(/The cache lives for one request/)).toBeTruthy()
    fireEvent.click(
      within(panel).getByRole('switch', { name: 'Approve learnings first for acme/poster' }),
    )
    await waitFor(() =>
      expect(state.approvalPatches).toEqual([{ id: 'r3', body: { approveLearnings: true } }]),
    )
  })

  it('can’t answer in threads unless the repository publishes', async () => {
    mount('/repositories?repo=r2', { repositories: [widgets, gadgets, poster] })
    const panel = await settingsFor('acme/gadgets')
    const toggle = await within(panel).findByRole('switch', {
      name: 'Reply in review threads for acme/gadgets',
    })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(
      toggle.hasAttribute('data-disabled') || toggle.getAttribute('aria-disabled') === 'true',
    ).toBe(true)
    fireEvent.click(
      await within(panel).findByRole('button', { name: /^Learnings for acme\/gadgets/ }),
    )
    expect(await within(panel).findByText(/needs Automatic · Publish to GitHub/)).toBeTruthy()
  })
})
