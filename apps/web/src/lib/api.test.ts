// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Schema } from 'effect'
import type { Status } from '@rook/core'
import { ApiError, loadApiClient, rook, setUnauthorizedHandler } from './api'
import { requestBody, requestUrl } from '../test/dom'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const anonymous: Status = { auth: 'anonymous', mode: 'local' }

interface Sent {
  url: string
  init: RequestInit & { headers: Record<string, string> }
}

function stubFetch(respond: (sent: Sent) => Response | Promise<Response> = () => json(anonymous)) {
  const sent: Array<Sent> = []
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Sent = {
      url: requestUrl(input),
      init: { ...init, headers: Object.fromEntries(new Headers(init?.headers)) },
    }
    sent.push(call)
    return respond(call)
  })
  vi.stubGlobal('fetch', fn)
  return { sent, fn }
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('expected the call to be rejected')
    },
    (error: unknown) => error,
  )

afterEach(() => {
  vi.unstubAllGlobals()
  setUnauthorizedHandler(undefined)
})

describe('rook client requests', () => {
  it('sends same-origin JSON from the shared contract and parses the body', async () => {
    const { sent } = stubFetch()
    await expect(rook((c) => c.rook.logout({ payload: {} }))).resolves.toEqual(anonymous)
    const [{ url, init }] = sent
    expect(url).toBe('/api/logout')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('same-origin')
    expect(init.cache).toBe('no-store')
    expect(init.headers['content-type']).toContain('application/json')
    expect(init.headers.accept).toContain('application/json')
    expect(requestBody(init, Schema.Unknown)).toEqual({})
  })

  it('sends reads without a body and encodes path parameters', async () => {
    const { sent } = stubFetch(() => json({ error: 'Review not found' }, 404))
    await failure(rook((c) => c.rook.review({ params: { id: 'a/b c' } })))
    expect(sent[0].url).toBe('/api/reviews/a%2Fb%20c')
    expect(sent[0].init.method).toBe('GET')
    expect(sent[0].init.body ?? undefined).toBeUndefined()
  })

  it('sends deletes as same-origin JSON mutations', async () => {
    const { sent } = stubFetch(() => json({ ok: true }))
    await expect(
      rook((c) => c.rook.deleteProvider({ params: { id: 'p1' }, payload: {} })),
    ).resolves.toEqual({
      ok: true,
    })
    expect(sent[0].url).toBe('/api/providers/p1')
    expect(sent[0].init.method).toBe('DELETE')
    expect(sent[0].init.headers['content-type']).toContain('application/json')
    expect(requestBody(sent[0].init, Schema.Unknown)).toEqual({})
  })

  it('sends the typed payload of a mutation', async () => {
    const { sent } = stubFetch()
    await rook((c) => c.rook.login({ payload: { username: 'operator', password: 'pw' } }))
    expect(sent[0].url).toBe('/api/login')
    expect(requestBody(sent[0].init, Schema.Unknown)).toEqual({
      username: 'operator',
      password: 'pw',
    })
  })

  it('rejects a request that breaks the contract before anything is sent', async () => {
    const { fn } = stubFetch()
    const error = await failure(rook((c) => c.rook.updateSettings({ payload: { maxFiles: 1.5 } })))
    expect(error).toBeInstanceOf(ApiError)
    expect(fn).not.toHaveBeenCalled()
  })
})

describe('rook client failures', () => {
  it('surfaces the server error message and status', async () => {
    stubFetch(() => json({ error: 'Bad token' }, 403))
    await expect(
      rook((c) => c.rook.setup({ payload: { token: 't', username: 'u', password: 'p' } })),
    ).rejects.toMatchObject({ status: 403, message: 'Bad token' })
  })

  it('falls back to a generic message when the error body is not JSON', async () => {
    stubFetch(() => new Response('<html>', { status: 502 }))
    await expect(rook((c) => c.rook.snapshot())).rejects.toMatchObject({
      status: 502,
      message: 'Request failed (502)',
    })
  })

  it('keeps the status when a declared error has the wrong shape', async () => {
    stubFetch(() => json({ nope: 1 }, 404))
    await expect(rook((c) => c.rook.review({ params: { id: 'r1' } }))).rejects.toMatchObject({
      status: 404,
      message: 'Request failed (404)',
    })
  })

  it('keeps the status of an undeclared error status', async () => {
    stubFetch(() => json({ error: 'teapot' }, 418))
    await expect(rook((c) => c.rook.snapshot())).rejects.toMatchObject({
      status: 418,
      message: 'Request failed (418)',
    })
  })

  it('reports an unreachable server distinctly, without leaking the request', async () => {
    stubFetch(() => {
      throw new TypeError('Failed to fetch http://127.0.0.1:3000/api/status')
    })
    const error = await failure(rook((c) => c.rook.status()))
    expect(error instanceof ApiError && error.isNetwork).toBe(true)
    expect(error).toMatchObject({ message: expect.not.stringMatching(/api\/status|127\.0\.0\.1/) })
  })

  it('rejects a success body that does not match the contract', async () => {
    for (const body of [{ auth: 'sneaky', mode: 'local' }, { auth: 'authenticated' }, [], null]) {
      stubFetch(() => json(body))
      const error = await failure(rook((c) => c.rook.status()))
      expect(error).toBeInstanceOf(ApiError)
      expect(error).toMatchObject({ message: expect.not.stringMatching(/sneaky/) })
    }
  })

  it('rejects arrays and records with the wrong element shape', async () => {
    stubFetch(() => json([{ name: 'Connectivity' }]))
    await expect(
      rook((c) => c.rook.testProvider({ params: { id: 'p1' }, payload: {} })),
    ).rejects.toBeInstanceOf(ApiError)
    stubFetch(() => json({ cursor: 1, reviews: 'none', repositories: [], providers: [] }))
    await expect(rook((c) => c.rook.snapshot())).rejects.toBeInstanceOf(ApiError)
  })

  it('rejects an unreadable success body', async () => {
    stubFetch(
      () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    )
    await expect(rook((c) => c.rook.status())).rejects.toMatchObject({
      status: expect.any(Number),
      message: expect.stringMatching(/unreadable|did not match/),
    })
  })
})

describe('session handling', () => {
  it('calls the unauthorized handler on 401, except for login and setup', async () => {
    const handler = vi.fn()
    setUnauthorizedHandler(handler)
    stubFetch(() => json({ error: 'nope' }, 401))
    await failure(rook((c) => c.rook.snapshot()))
    expect(handler).toHaveBeenCalledTimes(1)
    await expect(
      rook((c) => c.rook.login({ payload: { username: 'u', password: 'p' } })),
    ).rejects.toMatchObject({ status: 401, message: 'nope' })
    await failure(
      rook((c) => c.rook.setup({ payload: { token: 't', username: 'u', password: 'p' } })),
    )
    expect(handler).toHaveBeenCalledTimes(1)
    await failure(rook((c) => c.rook.logout({ payload: {} })))
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it('treats a 401 without a readable body as a lost session too', async () => {
    const handler = vi.fn()
    setUnauthorizedHandler(handler)
    stubFetch(() => new Response('', { status: 401 }))
    await expect(rook((c) => c.rook.getSettings())).rejects.toMatchObject({
      status: 401,
      message: 'Request failed (401)',
    })
    expect(handler).toHaveBeenCalledTimes(1)
  })
})

describe('cancellation', () => {
  it('passes the abort signal to fetch and rejects with an AbortError', async () => {
    let seen: AbortSignal | undefined
    stubFetch(
      ({ init }) =>
        new Promise<Response>((_, reject) => {
          seen = init.signal ?? undefined
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          )
        }),
    )
    await loadApiClient()
    const controller = new AbortController()
    const pending = rook((c) => c.rook.snapshot(), controller.signal)
    await vi.waitFor(() => expect(seen).toBeDefined())
    controller.abort()
    const error = await failure(pending)
    expect(error).toBeInstanceOf(DOMException)
    expect(error).toMatchObject({ name: 'AbortError' })
    expect(seen?.aborted).toBe(true)
  })

  it('does not send a request whose signal is already aborted', async () => {
    const { fn } = stubFetch()
    const error = await failure(rook((c) => c.rook.status(), AbortSignal.abort()))
    expect(error).toMatchObject({ name: 'AbortError' })
    expect(fn).not.toHaveBeenCalled()
  })
})
