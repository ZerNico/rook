import { describe, expect, it } from 'vitest'
import {
  discoverModelLimits,
  METADATA_MAX_BYTES,
  METADATA_TIMEOUT_MS,
  parseModelLimits,
} from './model-metadata'
import type { Fetcher } from './model-metadata'

const list = (...data: Array<unknown>) => ({ data })
const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), init)

describe('parseModelLimits', () => {
  it('reads the documented fields of the exact model only', () => {
    const body = list(
      { id: 'other', context_length: 8192 },
      { id: 'm', context_length: 128_000, max_input_tokens: 100_000, max_output_tokens: 16_000 },
    )
    expect(parseModelLimits(body, 'm')).toEqual({
      contextWindowTokens: 128_000,
      maxInputTokens: 100_000,
      maxOutputTokens: 16_000,
    })
    // Not a prefix, case-insensitive or suffix match.
    expect(parseModelLimits(body, 'M')).toBeUndefined()
    expect(parseModelLimits(body, 'ot')).toBeUndefined()
    expect(parseModelLimits(list({ id: 'm:free', context_length: 9000 }), 'm')).toBeUndefined()
  })

  it('reads OpenRouter provider and per-request limits and keeps the smaller value', () => {
    const entry = {
      id: 'vendor/model',
      context_length: 200_000,
      top_provider: { context_length: 128_000, max_completion_tokens: 32_000 },
      per_request_limits: { prompt_tokens: 90_000, completion_tokens: 8000 },
      max_output_tokens: 16_000,
    }
    expect(parseModelLimits(list(entry), 'vendor/model')).toEqual({
      contextWindowTokens: 128_000,
      maxInputTokens: 90_000,
      maxOutputTokens: 8000,
    })
  })

  it('reports an empty profile for a listed model without limits', () => {
    expect(parseModelLimits(list({ id: 'm', object: 'model', owned_by: 'x' }), 'm')).toEqual({})
  })

  it('never guesses: unlisted, duplicated or malformed lists yield nothing', () => {
    expect(parseModelLimits(list({ id: 'a' }), 'm')).toBeUndefined()
    expect(
      parseModelLimits(
        list({ id: 'm', context_length: 9000 }, { id: 'm', context_length: 64_000 }),
        'm',
      ),
    ).toBeUndefined()
    for (const body of [null, 'x', [], {}, { data: {} }, { models: [{ id: 'm' }] }]) {
      expect(parseModelLimits(body, 'm')).toBeUndefined()
    }
  })

  it('drops a field when any reported value is invalid, never substituting a larger one', () => {
    // 4096 is real but below the supported range; the larger 128000 must not win.
    expect(
      parseModelLimits(
        list({ id: 'm', context_length: 4096, top_provider: { context_length: 128_000 } }),
        'm',
      ),
    ).toEqual({})
    for (const bad of [0, -1, 8192.5, '32768', Number.NaN, 2 ** 60, true, {}]) {
      expect(parseModelLimits(list({ id: 'm', context_length: bad }), 'm')).toEqual({})
    }
    expect(
      parseModelLimits(
        list({ id: 'm', context_length: 32_768, max_output_tokens: 100, max_input_tokens: 5 }),
        'm',
      ),
    ).toEqual({ contextWindowTokens: 32_768 })
  })

  it('does not store an input cap larger than the window', () => {
    expect(
      parseModelLimits(list({ id: 'm', context_length: 16_384, max_input_tokens: 20_000 }), 'm'),
    ).toEqual({ contextWindowTokens: 16_384 })
  })
})

describe('discoverModelLimits', () => {
  const config = { baseUrl: 'https://llm.example.invalid/v1/', model: 'm', apiKey: 'sk-secret-123' }
  const seen: Array<{ url: string; init: RequestInit }> = []
  const answer =
    (respond: () => Response | Promise<Response>): Fetcher =>
    async (url, init) => {
      seen.push({ url, init })
      return respond()
    }

  it('requests the normalized models URL without redirects, cookies or a long wait', async () => {
    seen.length = 0
    const limits = await discoverModelLimits(
      answer(() => json(list({ id: 'm', context_length: 64_000 }))),
      { ...config, baseUrl: 'https://LLM.example.invalid/v1/chat/completions' },
    )
    expect(limits).toEqual({ contextWindowTokens: 64_000 })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toBe('https://llm.example.invalid/v1/models')
    expect(seen[0]?.init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' })
    expect(seen[0]?.init.headers).toEqual({
      accept: 'application/json',
      authorization: 'Bearer sk-secret-123',
    })
    expect(seen[0]?.init.signal).toBeInstanceOf(AbortSignal)
    expect(METADATA_TIMEOUT_MS).toBeLessThanOrEqual(10_000)
  })

  it('sends no authorization header without a key', async () => {
    seen.length = 0
    await discoverModelLimits(
      answer(() => json(list())),
      { baseUrl: 'http://127.0.0.1:9', model: 'm' },
    )
    expect(seen[0]?.url).toBe('http://127.0.0.1:9/models')
    expect(seen[0]?.init.headers).toEqual({ accept: 'application/json' })
  })

  it('tolerates unsupported, failing and malformed endpoints', async () => {
    const attempts: Array<Fetcher> = [
      answer(() => json({ error: 'nope' }, { status: 404 })),
      answer(() => json({ error: 'sk-secret-123' }, { status: 500 })),
      answer(() => json({}, { status: 302, headers: { location: 'https://evil.invalid/' } })),
      answer(() => new Response('<html>not json</html>', { status: 200 })),
      answer(() => new Response('', { status: 200 })),
      () => Promise.reject(new TypeError('redirect mode is set to error')),
      () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
      answer(() => json(list({ id: 'other', context_length: 9000 }))),
    ]
    for (const fetcher of attempts) {
      expect(await discoverModelLimits(fetcher, config)).toBeUndefined()
    }
    // An unusable base URL never reaches the network.
    seen.length = 0
    expect(
      await discoverModelLimits(
        answer(() => json(list({ id: 'm', context_length: 64_000 }))),
        { ...config, baseUrl: 'nope' },
      ),
    ).toBeUndefined()
    expect(seen).toHaveLength(0)
  })

  it('refuses oversized bodies by header and by streamed size', async () => {
    const huge = 'x'.repeat(METADATA_MAX_BYTES + 1)
    const declared = answer(
      () =>
        new Response(JSON.stringify(list({ id: 'm', context_length: 64_000 })), {
          headers: { 'content-length': String(METADATA_MAX_BYTES + 1) },
        }),
    )
    expect(await discoverModelLimits(declared, config)).toBeUndefined()
    const padded = answer(
      () =>
        new Response(`{"data":[{"id":"m","context_length":64000,"pad":"${huge}"}]}`, {
          status: 200,
        }),
    )
    expect(await discoverModelLimits(padded, config)).toBeUndefined()
  })
})
