// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Schema } from 'effect'
import type { Provider } from '@rook/core'
import { ProviderDialog, TestDialog } from './provider-dialogs'
import { clearProviderTests, useProviderTest } from '../lib/provider-tests'
import { installBrowserStubs, jsonResponse, requestBody, requestUrl } from '../test/dom'

const saved: Provider = {
  id: 'p1',
  name: 'Main',
  baseUrl: 'https://llm.example.com/v1',
  model: 'm-large',
  hasKey: true,
  contextWindowTokens: 64_000,
  maxOutputTokens: 6000,
}

let calls: Array<{ method: string; url: string; body?: unknown }> = []

function stub(routes: Record<string, () => Response> = {}) {
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input)
      const method = init?.method ?? 'GET'
      calls.push({ method, url, body: requestBody(init, Schema.Unknown) })
      const handler = routes[`${method} ${url}`]
      return handler ? handler() : jsonResponse({ error: `unmocked ${method} ${url}` }, 500)
    }),
  )
}

function wrap(node: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return {
    qc,
    ...render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>),
    wrapper: (n: React.ReactNode) => <QueryClientProvider client={qc}>{n}</QueryClientProvider>,
  }
}

const field = (label: RegExp | string) => screen.getByLabelText<HTMLInputElement>(label)
const type = (label: RegExp | string, value: string) =>
  fireEvent.change(field(label), { target: { value } })
// jsdom has no modal top layer, so role queries inside the dialog must include hidden nodes.
const role = (r: 'tab' | 'button' | 'status' | 'alert', name?: RegExp | string) =>
  screen.getByRole<HTMLElement>(r, { name, hidden: true })
const openLimits = () => fireEvent.click(role('tab', /model limits/i))

beforeEach(() => installBrowserStubs({ desktop: true }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  clearProviderTests()
})

describe('ProviderDialog connection', () => {
  it('fills the endpoint and name from the setup presets when adding a provider', () => {
    stub()
    wrap(<ProviderDialog target="new" onClose={vi.fn()} />)
    const presets = screen.getByRole('group', { name: 'Endpoint presets', hidden: true })
    expect(presets.textContent).toBe('OpenAIOpenRouterOllamaOther')
    fireEvent.click(role('button', 'Ollama'))
    expect(field('Endpoint').value).toBe('http://localhost:11434/v1')
    expect(field('Name').value).toBe('Ollama')
    expect(role('button', 'Ollama').getAttribute('aria-pressed')).toBe('true')
    // Another preset replaces a preset name, never one the operator typed.
    fireEvent.click(role('button', 'OpenAI'))
    expect(field('Name').value).toBe('OpenAI')
    expect(field('Model').placeholder).toBe('gpt-5')
    type('Name', 'Team gateway')
    fireEvent.click(role('button', 'OpenRouter'))
    expect(field('Name').value).toBe('Team gateway')
    fireEvent.click(role('button', 'Other'))
    expect(field('Endpoint').value).toBe('')
  })

  it('keeps presets out of the editor for a saved provider', () => {
    stub()
    wrap(<ProviderDialog target={saved} onClose={vi.fn()} />)
    expect(screen.queryByRole('group', { name: 'Endpoint presets', hidden: true })).toBeNull()
  })

  it('treats a missing API key as normal', () => {
    stub()
    wrap(<ProviderDialog target="new" onClose={vi.fn()} />)
    expect(screen.getByText(/Optional. Local endpoints often need none./)).toBeTruthy()
  })
})

describe('ProviderDialog model limits', () => {
  it('keeps limits out of the way, and out of the request, until they are set', async () => {
    stub({ 'POST /api/providers': () => jsonResponse(saved) })
    wrap(<ProviderDialog target="new" onClose={vi.fn()} />)
    expect(screen.queryByLabelText(/context window/i)).toBeNull()
    type('Name', 'Main')
    type('Endpoint', 'https://llm.example.com/v1')
    type('Model', 'm-large')
    fireEvent.click(role('button', 'Add provider'))
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true))
    const body = calls.find((c) => c.method === 'POST')?.body
    expect(body).toMatchObject({ name: 'Main', baseUrl: 'https://llm.example.com/v1' })
    expect(body).not.toHaveProperty('contextWindowTokens')
    expect(body).not.toHaveProperty('maxInputTokens')
    expect(body).not.toHaveProperty('maxOutputTokens')
  })

  it('opens collapsed even when limits are saved, and summarizes them instead', () => {
    stub()
    wrap(<ProviderDialog target={saved} onClose={vi.fn()} />)
    expect(screen.queryByLabelText(/context window/i)).toBeNull()
    const line = screen.getByTestId('effective-limits').textContent
    expect(line).toMatch(/Window 64,000 · manual/)
    expect(line).toMatch(/Output reserve 6,000 · manual/)
    // Save and Cancel live in a footer outside the scrolling fields, so they are always visible.
    const actions = screen.getByTestId('provider-actions')
    expect(actions.contains(role('button', 'Save changes'))).toBe(true)
    expect(actions.contains(role('button', 'Cancel'))).toBe(true)
    expect(actions.parentElement?.querySelector('input')).not.toBeNull()
    expect(actions.querySelector('input')).toBeNull()
    openLimits()
    expect(field(/context window/i).value).toBe('64000')
    expect(actions.contains(field(/context window/i))).toBe(false)
  })

  it('shows the applicable defaults and sources before anything is typed, even collapsed', () => {
    stub()
    wrap(<ProviderDialog target="new" onClose={vi.fn()} />)
    const line = screen.getByTestId('effective-limits').textContent
    expect(line).toMatch(/Window 32,768 · default/)
    expect(line).toMatch(/Output reserve 4,096 · default/)
    expect(line).toMatch(/Input 28,672 · calculated/)
    expect(line).not.toMatch(/detected|manual/)
  })

  it('sends manual values as flat fields and never sends the shown defaults', async () => {
    stub({ 'POST /api/providers': () => jsonResponse(saved) })
    wrap(<ProviderDialog target="new" onClose={vi.fn()} />)
    type('Name', 'Main')
    type('Endpoint', 'https://llm.example.com/v1')
    type('Model', 'm-large')
    openLimits()
    // Blank fields show the value in use and its source; the fields themselves stay empty.
    expect(field(/context window/i).value).toBe('')
    expect(field(/context window/i).placeholder).toBe('32,768 default')
    expect(field(/max output/i).placeholder).toBe('4,096 default')
    expect(field(/max input/i).placeholder).toBe('28,672 calculated')
    expect(screen.getByText('Default 32,768 · not detected')).toBeTruthy()
    expect(screen.getByText('Default 4,096 · reserved for the reply')).toBeTruthy()
    expect(screen.getByText('Calculated 28,672 · window minus output reserve')).toBeTruthy()

    type(/context window/i, '128,000')
    type(/max output/i, '8192')
    // What is left blank follows what was typed.
    expect(field(/max input/i).placeholder).toBe('119,808 calculated')
    expect(screen.getAllByText(/^Manual/)).toHaveLength(2)
    fireEvent.click(role('button', 'Add provider'))
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true))
    const body = calls.find((c) => c.method === 'POST')?.body
    expect(body).toMatchObject({ contextWindowTokens: 128_000, maxOutputTokens: 8192 })
    expect(body).not.toHaveProperty('maxInputTokens')
  })

  it('blocks invalid limits with an explanation and does not post', () => {
    stub()
    wrap(<ProviderDialog target="new" onClose={vi.fn()} />)
    type('Name', 'Main')
    type('Endpoint', 'https://llm.example.com/v1')
    type('Model', 'm')
    openLimits()
    type(/context window/i, '100')
    expect(screen.getByText(/8,192 to 10,000,000/)).toBeTruthy()
    expect(field(/context window/i).getAttribute('aria-invalid')).toBe('true')
    const submit = role('button', 'Add provider')
    expect(submit.hasAttribute('disabled')).toBe(true)
    type(/context window/i, '16000')
    type(/max input/i, '20000')
    expect(role('alert').textContent).toMatch(/cannot exceed the context window/)
    expect(submit.hasAttribute('disabled')).toBe(true)
    expect(calls).toHaveLength(0)
  })

  it('resets a cleared manual value with null', async () => {
    stub({ 'POST /api/providers': () => jsonResponse(saved) })
    wrap(<ProviderDialog target={saved} onClose={vi.fn()} />)
    openLimits()
    expect(field(/context window/i).value).toBe('64000')
    type(/context window/i, '')
    fireEvent.click(role('button', 'Save changes'))
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true))
    expect(calls[0]?.body).toMatchObject({
      id: 'p1',
      contextWindowTokens: null,
      maxOutputTokens: 6000,
    })
    expect(calls[0]?.body).not.toHaveProperty('maxInputTokens')
  })

  it('clears stale limits before submitting a different model, and restores them if reverted', async () => {
    stub({ 'POST /api/providers': () => jsonResponse(saved) })
    wrap(
      <ProviderDialog
        target={{ ...saved, detectedLimits: { contextWindowTokens: 64_000 } }}
        onClose={vi.fn()}
      />,
    )
    openLimits()
    fireEvent.click(role('tab', 'Connection'))
    type('Model', 'm-small')
    openLimits()
    expect(field(/context window/i).value).toBe('')
    expect(field(/max output/i).value).toBe('')
    expect(role('status').textContent).toMatch(/limits saved for the old one are cleared/i)
    // Detected values belonged to the old model; the blank fields fall back to the defaults.
    expect(field(/context window/i).placeholder).toBe('32,768 default')
    expect(screen.getByText('Default 32,768 · not detected')).toBeTruthy()

    fireEvent.click(role('tab', 'Connection'))
    type('Model', 'm-large')
    openLimits()
    expect(field(/context window/i).value).toBe('64000')
    expect(screen.queryByRole('status', { hidden: true })).toBeNull()

    fireEvent.click(role('tab', 'Connection'))
    type('Endpoint', 'https://other.example.com/v1')
    openLimits()
    expect(field(/context window/i).value).toBe('')
    fireEvent.click(role('button', 'Save changes'))
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true))
    expect(calls[0]?.body).toMatchObject({
      baseUrl: 'https://other.example.com/v1',
      contextWindowTokens: null,
      maxInputTokens: null,
      maxOutputTokens: null,
    })
  })

  it('shows what the endpoint reported as detected, and only that', () => {
    stub()
    wrap(
      <ProviderDialog
        target={{
          ...saved,
          contextWindowTokens: undefined,
          maxOutputTokens: undefined,
          detectedLimits: { contextWindowTokens: 200_000 },
        }}
        onClose={vi.fn()}
      />,
    )
    expect(screen.getByTestId('effective-limits').textContent).toMatch(/Window 200,000 · detected/)
    openLimits()
    expect(field(/context window/i).placeholder).toBe('200,000 detected')
    expect(screen.getByText('Detected 200,000')).toBeTruthy()
    // Nothing reported an output cap, so that stays a default and is not called detected.
    expect(field(/max output/i).placeholder).toBe('4,096 default')
    expect(field(/max input/i).placeholder).toBe('195,904 calculated')
  })

  it('shows a typed window capped by the endpoint instead of the typed number', () => {
    stub()
    wrap(
      <ProviderDialog
        target={{
          ...saved,
          contextWindowTokens: 300_000,
          maxOutputTokens: undefined,
          detectedLimits: { contextWindowTokens: 200_000 },
        }}
        onClose={vi.fn()}
      />,
    )
    openLimits()
    expect(field(/context window/i).value).toBe('300000')
    expect(screen.getByText('Capped at 200,000 · detected')).toBeTruthy()
  })
})

describe('TestDialog', () => {
  it('runs the server-side test, refetches the snapshot and never calls the endpoint itself', async () => {
    stub({
      'POST /api/providers/p1/test': () => jsonResponse([{ name: 'Connectivity', ok: true }]),
      'GET /api/snapshot': () =>
        jsonResponse({ cursor: 1, reviews: [], repositories: [], providers: [] }),
    })
    const { qc, rerender, wrapper } = wrap(
      <TestDialog provider={{ ...saved, contextWindowTokens: undefined }} onClose={vi.fn()} />,
    )
    // A fetched snapshot makes the invalidation observable.
    qc.setQueryData(['snapshot'], { cursor: 0, reviews: [], repositories: [], providers: [] })
    const refetched = vi.spyOn(qc, 'invalidateQueries')
    fireEvent.click(role('button', 'Run test'))
    expect(await screen.findByText('Connectivity')).toBeTruthy()
    expect(screen.getByText('Passed every check just now.')).toBeTruthy()
    await waitFor(() => expect(refetched).toHaveBeenCalledWith({ queryKey: ['snapshot'] }))
    expect(calls.map((c) => `${c.method} ${c.url}`)).toContain('POST /api/providers/p1/test')
    expect(calls.every((c) => c.url.startsWith('/api/'))).toBe(true)
    expect(screen.getByTestId('tested-limits').textContent).toMatch(/Window 32,768 · default/)

    // When the refetched provider carries discovered limits, they appear without a new request.
    rerender(
      wrapper(
        <TestDialog
          provider={{
            ...saved,
            contextWindowTokens: undefined,
            detectedLimits: { contextWindowTokens: 131_072 },
          }}
          onClose={vi.fn()}
        />,
      ),
    )
    expect(screen.getByTestId('tested-limits').textContent).toMatch(/Window 131,072 · detected/)
  })

  it('remembers the result for this provider so the list can show it with its time', async () => {
    stub({
      'POST /api/providers/p1/test': () =>
        jsonResponse([
          { name: 'Connectivity', ok: true },
          { name: 'Tool calls', ok: false, detail: 'No tool call returned' },
        ]),
      'GET /api/snapshot': () =>
        jsonResponse({ cursor: 1, reviews: [], repositories: [], providers: [] }),
    })
    let seen: ReturnType<typeof useProviderTest>
    function Probe() {
      seen = useProviderTest(saved)
      return null
    }
    wrap(
      <>
        <TestDialog provider={saved} onClose={vi.fn()} />
        <Probe />
      </>,
    )
    expect(seen).toBeUndefined()
    fireEvent.click(role('button', 'Run test'))
    expect(await screen.findByText('Some checks failed just now.')).toBeTruthy()
    expect(seen?.checks).toHaveLength(2)
    expect(Number.isNaN(Date.parse(seen?.at ?? ''))).toBe(false)
  })
})
