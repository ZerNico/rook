// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { SettingsPatch } from '@rook/api'
import type { ReviewSettings, Snapshot, Status } from '@rook/core'
import { createAppRouter } from '../router'
import {
  FakeEventSource,
  installBrowserStubs,
  jsonResponse,
  requestBody,
  requestUrl,
} from '../test/dom'

const authed: Status = { auth: 'authenticated', mode: 'local', username: 'operator' }
const empty: Snapshot = { cursor: 3, reviews: [], repositories: [], providers: [] }

const base = (): ReviewSettings => ({
  wallSeconds: { value: 600, source: 'default' },
  maxRequests: { value: 40, source: 'default' },
  maxToolCalls: { value: 80, source: 'database' },
  maxFindings: { value: 10, source: 'default' },
  maxFiles: { value: 200, source: 'default' },
  maxTokens: { value: 400_000, source: 'default' },
})

/** What each limit returns to when its saved value is restored. */
const defaults = {
  wallSeconds: 1500,
  maxRequests: 100,
  maxToolCalls: 200,
  maxFindings: 10,
  maxFiles: 200,
  maxTokens: 2_000_000,
}
const isLimitKey = (k: string): k is keyof typeof defaults => k in defaults

interface Server {
  settings: ReviewSettings
  patches: Array<unknown>
  onPatch?: (body: SettingsPatch) => Response | undefined
}

function setup(server: Server) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input)
    const method = init?.method ?? 'GET'
    if (url === '/api/status') {
      return jsonResponse(authed)
    }
    if (url.startsWith('/api/snapshot')) {
      return jsonResponse(empty)
    }
    if (url === '/api/settings' && method === 'GET') {
      return jsonResponse(server.settings)
    }
    if (url === '/api/repository-defaults') {
      return jsonResponse({ mode: 'manual', summary: 'description' })
    }
    if (url === '/api/settings' && method === 'PATCH') {
      const body = requestBody(init, SettingsPatch) ?? {}
      server.patches.push(body)
      const custom = server.onPatch?.(body)
      if (custom) {
        return custom
      }
      for (const [k, v] of Object.entries(body)) {
        // null restores the built-in default; a number is saved in the database.
        const next =
          v === null
            ? { value: isLimitKey(k) ? defaults[k] : 0, source: 'default' as const }
            : { value: v, source: 'database' as const }
        server.settings = { ...server.settings, [k]: next }
      }
      return jsonResponse(server.settings)
    }
    return jsonResponse({ error: `unmocked ${method} ${url}` }, 500)
  })
  vi.stubGlobal('fetch', fn)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  const router = createAppRouter(qc, createMemoryHistory({ initialEntries: ['/settings'] }))
  render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return { qc, router, fn }
}

const input = (name: string) => screen.getByRole<HTMLInputElement>('textbox', { name })
const type = (name: string, value: string) => fireEvent.change(input(name), { target: { value } })
const save = () => screen.getByRole<HTMLButtonElement>('button', { name: /^Save/ })

beforeEach(() => {
  installBrowserStubs({ desktop: true })
  FakeEventSource.instances = []
  vi.stubGlobal('EventSource', FakeEventSource)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Review limits', () => {
  it('shows each limit with its unit, range and where the value comes from', async () => {
    setup({ settings: base(), patches: [] })
    const form = await screen.findByRole('form', { name: 'Review limits' })
    expect(input('Wall time').value).toBe('600')
    expect(input('Tokens').value).toBe('400000')
    expect(within(form).getByText('seconds')).toBeTruthy()
    expect(within(form).getByText('10–3,600')).toBeTruthy()
    // Auto-sized ceilings, a fixed value saved in Rook, and plain defaults read differently.
    expect(within(form).getAllByText('Auto-sized ceiling')).toHaveLength(3)
    expect(within(form).getAllByText('Fixed')).toHaveLength(1)
    expect(within(form).getAllByText('Default')).toHaveLength(2)
    // Only a value saved in Rook can be restored.
    expect(within(form).getAllByRole('button', { name: /^Restore default for/ })).toHaveLength(1)
    expect(
      within(form).getByRole('button', { name: 'Restore default for Tool calls' }),
    ).toBeTruthy()
    expect(save().disabled).toBe(true)
  })

  it('says that saving fixes an auto-sized limit while it is being edited', async () => {
    setup({ settings: base(), patches: [] })
    await screen.findByRole('form', { name: 'Review limits' })
    type('Wall time', '900')
    expect(screen.getByText('Will use a fixed limit')).toBeTruthy()
    // Limits that are not auto-sized have nothing to say.
    type('Findings', '12')
    expect(screen.getAllByText('Will use a fixed limit')).toHaveLength(1)
  })

  it('restores one saved limit to its default without a draft or touching other edits', async () => {
    const server: Server = { settings: base(), patches: [] }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })
    type('Changed files', '300')

    fireEvent.click(screen.getByRole('button', { name: 'Restore default for Tool calls' }))
    await waitFor(() => expect(server.patches).toEqual([{ maxToolCalls: null }]))
    await waitFor(() => expect(input('Tool calls').value).toBe('200'))
    expect(screen.queryByRole('button', { name: 'Restore default for Tool calls' })).toBeNull()
    // The unsaved edit survives, and the form is still dirty.
    expect(input('Changed files').value).toBe('300')
    expect(screen.getByText('Unsaved changes.')).toBeTruthy()

    fireEvent.click(save())
    await waitFor(() => expect(server.patches).toEqual([{ maxToolCalls: null }, { maxFiles: 300 }]))
    await waitFor(() => expect(screen.getByText('Saved.')).toBeTruthy())
  })

  it('drops an unsaved draft for the field it restores and says so', async () => {
    const server: Server = { settings: base(), patches: [] }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })
    type('Tool calls', '120')
    fireEvent.click(screen.getByRole('button', { name: 'Restore default for Tool calls' }))
    await waitFor(() => expect(screen.getByText('Tool calls restored to default.')).toBeTruthy())
    expect(input('Tool calls').value).toBe('200')
    expect(screen.getAllByText('Auto-sized ceiling')).toHaveLength(4)
    expect(save().disabled).toBe(true)
  })

  it('keeps the value and shows the reason when a restore fails', async () => {
    const server: Server = {
      settings: base(),
      patches: [],
      onPatch: () => jsonResponse({ error: 'Rook could not restore that.' }, 409),
    }
    setup(server)
    const form = await screen.findByRole('form', { name: 'Review limits' })
    fireEvent.click(screen.getByRole('button', { name: 'Restore default for Tool calls' }))
    expect((await within(form).findByRole('alert')).textContent).toBe(
      'Rook could not restore that.',
    )
    expect(input('Tool calls').value).toBe('80')
  })

  it('locks fields managed by the environment or the instance file and names the variable', async () => {
    const settings = base()
    settings.maxFiles = { value: 120, source: 'environment' }
    settings.wallSeconds = { value: 900, source: 'file' }
    const server: Server = { settings, patches: [] }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })

    const files = input('Changed files')
    expect(files.readOnly).toBe(true)
    expect(screen.getByText('Set by ROOK_REVIEW_MAX_FILES')).toBeTruthy()
    expect(screen.getByText('Set by the instance file')).toBeTruthy()
    expect(input('Wall time').readOnly).toBe(true)
    // Operator values are not ours to restore.
    expect(screen.queryByRole('button', { name: 'Restore default for Changed files' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Restore default for Wall time' })).toBeNull()

    // Typing into a read-only field is not possible in a browser; even a forced change is inert.
    fireEvent.change(files, { target: { value: '5' } })
    expect(input('Changed files').value).toBe('120')
    expect(save().disabled).toBe(true)
    expect(server.patches).toEqual([])
  })

  it('saves only the fields that changed and shows the server result', async () => {
    const server: Server = { settings: base(), patches: [] }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })

    type('Changed files', '300')
    type('Findings', '10') // same as saved: not a change
    expect(screen.getByText('Unsaved changes.')).toBeTruthy()
    fireEvent.click(save())

    await waitFor(() => expect(screen.getByText('Saved.')).toBeTruthy())
    expect(server.patches).toEqual([{ maxFiles: 300 }])
    expect(input('Changed files').value).toBe('300')
    expect(save().disabled).toBe(true)
    // Provenance moved from the default to the database.
    expect(screen.getAllByText('Fixed')).toHaveLength(2)
  })

  it('sends several changed fields in one request', async () => {
    const server: Server = { settings: base(), patches: [] }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })
    type('Wall time', '900')
    type('Model requests', '25')
    fireEvent.click(screen.getByRole('button', { name: 'Save 2 changes' }))
    await waitFor(() => expect(server.patches).toHaveLength(1))
    expect(server.patches[0]).toEqual({ wallSeconds: 900, maxRequests: 25 })
  })

  it('blocks invalid input before it reaches the server', async () => {
    const server: Server = { settings: base(), patches: [] }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })

    type('Changed files', '9000')
    expect(screen.getByText('Use 1 to 500.')).toBeTruthy()
    expect(input('Changed files').getAttribute('aria-invalid')).toBe('true')
    expect(save().disabled).toBe(true)

    type('Changed files', '12.5')
    expect(screen.getByText('Use a whole number.')).toBeTruthy()
    type('Changed files', '')
    expect(screen.getByText('Enter a number.')).toBeTruthy()
    expect(server.patches).toEqual([])
  })

  it('resets edits to the saved values', async () => {
    setup({ settings: base(), patches: [] })
    await screen.findByRole('form', { name: 'Review limits' })
    type('Changed files', '300')
    type('Tokens', 'nope')
    fireEvent.click(screen.getByRole('button', { name: 'Reset to saved' }))
    expect(input('Changed files').value).toBe('200')
    expect(input('Tokens').value).toBe('400000')
    expect(save().disabled).toBe(true)
  })

  it('keeps unsaved edits when a live refresh brings new values', async () => {
    const server: Server = { settings: base(), patches: [] }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    FakeEventSource.instances[0].open()

    type('Changed files', '300')

    // Someone else changes two limits, one of them the field being edited.
    server.settings = {
      ...server.settings,
      maxFiles: { value: 250, source: 'database' },
      maxFindings: { value: 15, source: 'database' },
    }
    FakeEventSource.instances[0].emit(4, { type: 'snapshot' })

    await waitFor(() => expect(input('Findings').value).toBe('15'))
    expect(input('Changed files').value).toBe('300')
    expect(
      screen.getByText('The saved value changed to 250 while you were editing. Your edit is kept.'),
    ).toBeTruthy()

    fireEvent.click(save())
    await waitFor(() => expect(server.patches).toEqual([{ maxFiles: 300 }]))
  })

  it('drops a pending edit once an operator takes the field over', async () => {
    const server: Server = { settings: base(), patches: [] }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    FakeEventSource.instances[0].open()

    type('Changed files', '300')
    type('Findings', '12')
    server.settings = { ...server.settings, maxFiles: { value: 100, source: 'environment' } }
    FakeEventSource.instances[0].emit(4, { type: 'snapshot' })

    await waitFor(() => expect(screen.getByText('Set by ROOK_REVIEW_MAX_FILES')).toBeTruthy())
    expect(input('Changed files').value).toBe('100')
    expect(input('Findings').value).toBe('12')
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(server.patches).toEqual([{ maxFindings: 12 }]))
  })

  it('keeps edits and shows the reason when the server rejects a save', async () => {
    const server: Server = {
      settings: base(),
      patches: [],
      onPatch: () => jsonResponse({ error: 'maxFiles is set by ROOK_REVIEW_MAX_FILES' }, 409),
    }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })
    type('Changed files', '300')
    fireEvent.click(save())
    const form = screen.getByRole('form', { name: 'Review limits' })
    expect((await within(form).findByRole('alert')).textContent).toBe(
      'maxFiles is set by ROOK_REVIEW_MAX_FILES',
    )
    expect(input('Changed files').value).toBe('300')
    expect(save().disabled).toBe(false)
  })

  it('asks before leaving the page with unsaved changes', async () => {
    const server: Server = { settings: base(), patches: [] }
    const { router } = setup(server)
    await screen.findByRole('form', { name: 'Review limits' })
    type('Changed files', '300')

    void router.navigate({ to: '/reviews', search: {} })
    expect(await screen.findByText('Discard unsaved limits?')).toBeTruthy()
    expect(router.state.location.pathname).toBe('/settings')

    // jsdom has no modal top layer, so the dialog's contents are found by text, not role.
    fireEvent.click(screen.getByText('Cancel'))
    await waitFor(() => expect(screen.queryByText('Discard unsaved limits?')).toBeNull())
    expect(input('Changed files').value).toBe('300')

    void router.navigate({ to: '/reviews', search: {} })
    fireEvent.click(await screen.findByText('Discard and leave'))
    await waitFor(() => expect(router.state.location.pathname).toBe('/reviews'))
  })

  it('leaves freely when nothing is changed', async () => {
    const { router } = setup({ settings: base(), patches: [] })
    await screen.findByRole('form', { name: 'Review limits' })
    await router.navigate({ to: '/reviews', search: {} })
    expect(router.state.location.pathname).toBe('/reviews')
  })

  it('explains a failed load without hiding the rest of Settings, and retries', async () => {
    let fail = true
    const fn = vi.fn(async (input: RequestInfo | URL) => {
      const url = requestUrl(input)
      if (url === '/api/status') {
        return jsonResponse(authed)
      }
      if (url.startsWith('/api/snapshot')) {
        return jsonResponse(empty)
      }
      if (url === '/api/settings') {
        return fail ? jsonResponse({ error: 'Settings unavailable' }, 503) : jsonResponse(base())
      }
      if (url === '/api/repository-defaults') {
        return jsonResponse({ mode: 'manual', summary: 'description' })
      }
      return jsonResponse({ error: 'unmocked' }, 500)
    })
    vi.stubGlobal('fetch', fn)
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <RouterProvider
          router={createAppRouter(qc, createMemoryHistory({ initialEntries: ['/settings'] }))}
        />
      </QueryClientProvider>,
    )
    // The query retries a 5xx once before giving up.
    expect(await screen.findByText('Settings unavailable', {}, { timeout: 4000 })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Appearance' })).toBeTruthy()
    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('form', { name: 'Review limits' })).toBeTruthy()
  })
})
