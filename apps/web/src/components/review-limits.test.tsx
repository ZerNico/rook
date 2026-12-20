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
import { formatRange } from '../lib/review-limits'

const authed: Status = { auth: 'authenticated', mode: 'local', username: 'operator' }
const empty: Snapshot = { cursor: 3, reviews: [], repositories: [], providers: [] }

const base = (): ReviewSettings => ({
  wallSeconds: { value: 600, source: 'default' },
  maxRequests: { value: 40, source: 'default' },
  maxToolCalls: { value: 80, source: 'database' },
  maxFindings: { value: 10, source: 'default' },
  maxFiles: { value: 200, source: 'default' },
  maxTokens: { value: 400_000, source: 'default' },
  investigators: { value: 1, source: 'default' },
})

/** What each limit returns to when it goes back to its built-in value. */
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
  const router = createAppRouter(
    qc,
    createMemoryHistory({ initialEntries: ['/settings?section=limits'] }),
  )
  render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return { qc, router, fn }
}

const input = (name: string) => screen.getByRole<HTMLInputElement>('textbox', { name })
const type = (name: string, value: string) => fireEvent.change(input(name), { target: { value } })
const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save changes' })
const choose = (field: string, choice: 'Automatic' | 'Default' | 'Custom') =>
  fireEvent.click(
    within(screen.getByRole('radiogroup', { name: `${field} setting` })).getByRole('radio', {
      name: choice,
    }),
  )
const row = (key: string) => {
  const el = document.querySelector<HTMLElement>(`[data-limit="${key}"]`)
  if (!el) {
    throw new Error(`no row for ${key}`)
  }
  return el
}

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
  it('shows each limit with an explicit choice, and numbers only for custom ones', async () => {
    setup({ settings: base(), patches: [] })
    const form = await screen.findByRole('form', { name: 'Review limits' })
    // Automatic limits name their ceiling in words. No box to type in until Custom is chosen.
    expect(
      within(row('wallSeconds')).getByText('Sized to each review, up to 600 seconds'),
    ).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: 'Maximum review time' })).toBeNull()
    expect(
      within(row('maxTokens')).getByText('Sized to each review, up to 400,000 tokens'),
    ).toBeTruthy()
    // Limits that are not sized to the review offer Default instead of Automatic.
    expect(within(row('maxFindings')).getByText('10 findings')).toBeTruthy()
    expect(
      within(screen.getByRole('radiogroup', { name: 'Maximum findings setting' })).getByRole(
        'radio',
        { name: 'Default' },
      ),
    ).toBeTruthy()
    // A custom value saved in Rook is an editable number with its range.
    expect(input('Repository tool calls').value).toBe('80')
    expect(within(row('maxToolCalls')).getByText(formatRange('maxToolCalls'))).toBeTruthy()
    expect(within(form).getAllByRole('radio', { name: 'Custom', checked: true })).toHaveLength(1)
    expect(form.textContent).not.toMatch(/[–—;]/)
    expect(save().disabled).toBe(true)
  })

  it('switches to a fixed limit only when Custom is chosen, and saves that choice', async () => {
    const server: Server = { settings: base(), patches: [] }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })
    choose('Maximum review time', 'Custom')
    // The box starts at the current ceiling. Saving it as is still fixes the limit.
    expect(input('Maximum review time').value).toBe('600')
    expect(screen.getByText('1 unsaved change')).toBeTruthy()
    type('Maximum review time', '900')
    fireEvent.click(save())
    await waitFor(() => expect(server.patches).toEqual([{ wallSeconds: 900 }]))
    await waitFor(() => expect(screen.getByText('Saved.')).toBeTruthy())
    expect(input('Maximum review time').value).toBe('900')
  })

  it('returns a custom limit to automatic with null and shows the ceiling after saving', async () => {
    const server: Server = { settings: base(), patches: [] }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })
    choose('Repository tool calls', 'Automatic')
    expect(screen.queryByRole('textbox', { name: 'Repository tool calls' })).toBeNull()
    expect(
      within(row('maxToolCalls')).getByText('Sized to each review after you save'),
    ).toBeTruthy()
    fireEvent.click(save())
    await waitFor(() => expect(server.patches).toEqual([{ maxToolCalls: null }]))
    expect(
      await within(row('maxToolCalls')).findByText('Sized to each review, up to 200 calls'),
    ).toBeTruthy()
    expect(save().disabled).toBe(true)
  })

  it('treats switching back before saving as no change, and keeps what was typed', async () => {
    setup({ settings: base(), patches: [] })
    await screen.findByRole('form', { name: 'Review limits' })
    choose('Maximum files', 'Custom')
    type('Maximum files', '300')
    choose('Maximum files', 'Default')
    expect(save().disabled).toBe(true)
    expect(screen.queryByText('1 unsaved change')).toBeNull()
    choose('Maximum files', 'Custom')
    expect(input('Maximum files').value).toBe('300')
  })

  it('shows operator values read-only with where they come from', async () => {
    const settings = base()
    settings.maxFiles = { value: 120, source: 'environment' }
    settings.wallSeconds = { value: 900, source: 'file' }
    const server: Server = { settings, patches: [] }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })

    const files = input('Maximum files')
    expect(files.readOnly).toBe(true)
    expect(files.value).toBe('120')
    expect(within(row('maxFiles')).getByText('ROOK_REVIEW_MAX_FILES')).toBeTruthy()
    expect(within(row('wallSeconds')).getByText('Set by the instance file')).toBeTruthy()
    expect(input('Maximum review time').readOnly).toBe(true)
    // No choice to make for values the operator owns.
    expect(screen.queryByRole('radiogroup', { name: 'Maximum files setting' })).toBeNull()
    expect(screen.queryByRole('radiogroup', { name: 'Maximum review time setting' })).toBeNull()

    fireEvent.change(files, { target: { value: '5' } })
    expect(input('Maximum files').value).toBe('120')
    expect(save().disabled).toBe(true)
    expect(server.patches).toEqual([])
  })

  it('sends several changes in one request', async () => {
    const server: Server = { settings: base(), patches: [] }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })
    type('Repository tool calls', '120')
    choose('Model requests', 'Custom')
    type('Model requests', '25')
    type('Repository tool calls', '80') // back to the saved value: not a change
    choose('Maximum findings', 'Custom')
    type('Maximum findings', '12')
    expect(screen.getByText('2 unsaved changes')).toBeTruthy()
    fireEvent.click(save())
    await waitFor(() => expect(server.patches).toHaveLength(1))
    expect(server.patches[0]).toEqual({ maxRequests: 25, maxFindings: 12 })
  })

  it('blocks invalid input before it reaches the server', async () => {
    const server: Server = { settings: base(), patches: [] }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })
    choose('Maximum files', 'Custom')
    type('Maximum files', '9000')
    expect(screen.getByText('Use 1 to 500.')).toBeTruthy()
    expect(input('Maximum files').getAttribute('aria-invalid')).toBe('true')
    expect(save().disabled).toBe(true)

    type('Maximum files', '12.5')
    expect(screen.getByText('Use a whole number.')).toBeTruthy()
    type('Maximum files', '')
    expect(screen.getByText('Enter a number.')).toBeTruthy()
    expect(server.patches).toEqual([])
  })

  it('discards changes back to what is saved', async () => {
    setup({ settings: base(), patches: [] })
    await screen.findByRole('form', { name: 'Review limits' })
    type('Repository tool calls', '300')
    choose('Token budget', 'Custom')
    type('Token budget', 'nope')
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    expect(input('Repository tool calls').value).toBe('80')
    expect(screen.queryByRole('textbox', { name: 'Token budget' })).toBeNull()
    expect(save().disabled).toBe(true)
  })

  it('keeps unsaved edits when a live refresh brings new values', async () => {
    const server: Server = { settings: base(), patches: [] }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    FakeEventSource.instances[0].open()

    type('Repository tool calls', '120')

    // Someone else changes two limits, one of them the field being edited.
    server.settings = {
      ...server.settings,
      maxToolCalls: { value: 150, source: 'database' },
      maxFindings: { value: 15, source: 'database' },
    }
    FakeEventSource.instances[0].emit(4, { type: 'snapshot' })

    await waitFor(() => expect(input('Maximum findings').value).toBe('15'))
    expect(input('Repository tool calls').value).toBe('120')
    expect(
      screen.getByText('Someone saved 150 while you were editing. Your edit is kept.'),
    ).toBeTruthy()

    fireEvent.click(save())
    await waitFor(() => expect(server.patches).toEqual([{ maxToolCalls: 120 }]))
  })

  it('drops a pending edit once an operator takes the field over', async () => {
    const server: Server = { settings: base(), patches: [] }
    setup(server)
    await screen.findByRole('form', { name: 'Review limits' })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    FakeEventSource.instances[0].open()

    choose('Maximum files', 'Custom')
    type('Maximum files', '300')
    choose('Maximum findings', 'Custom')
    type('Maximum findings', '12')
    server.settings = { ...server.settings, maxFiles: { value: 100, source: 'environment' } }
    FakeEventSource.instances[0].emit(4, { type: 'snapshot' })

    await waitFor(() => expect(screen.getByText('ROOK_REVIEW_MAX_FILES')).toBeTruthy())
    expect(input('Maximum files').value).toBe('100')
    expect(input('Maximum findings').value).toBe('12')
    fireEvent.click(save())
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
    choose('Maximum files', 'Custom')
    type('Maximum files', '300')
    fireEvent.click(save())
    const form = screen.getByRole('form', { name: 'Review limits' })
    expect((await within(form).findByRole('alert')).textContent).toBe(
      'maxFiles is set by ROOK_REVIEW_MAX_FILES',
    )
    expect(input('Maximum files').value).toBe('300')
    expect(save().disabled).toBe(false)
  })

  it('asks before leaving the page or the section with unsaved changes', async () => {
    const server: Server = { settings: base(), patches: [] }
    const { router } = setup(server)
    await screen.findByRole('form', { name: 'Review limits' })
    type('Repository tool calls', '300')

    fireEvent.click(screen.getByRole('link', { name: 'General' }))
    expect(await screen.findByText('Discard unsaved limits?')).toBeTruthy()
    expect(router.state.location.search).toEqual({ section: 'limits' })

    // jsdom has no modal top layer, so the dialog's contents are found by text, not role.
    fireEvent.click(screen.getByText('Cancel'))
    await waitFor(() => expect(screen.queryByText('Discard unsaved limits?')).toBeNull())
    expect(input('Repository tool calls').value).toBe('300')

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
      return jsonResponse({ error: 'unmocked' }, 500)
    })
    vi.stubGlobal('fetch', fn)
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <RouterProvider
          router={createAppRouter(
            qc,
            createMemoryHistory({ initialEntries: ['/settings?section=limits'] }),
          )}
        />
      </QueryClientProvider>,
    )
    // The query retries a 5xx once before giving up.
    expect(await screen.findByText('Settings unavailable', {}, { timeout: 4000 })).toBeTruthy()
    expect(screen.getByRole('navigation', { name: 'Settings sections' })).toBeTruthy()
    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('form', { name: 'Review limits' })).toBeTruthy()
  })
})
