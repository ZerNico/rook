import { describe, expect, it } from 'vitest'
import { GitHubClient } from '../src/client'
import { GitHubError, HttpError, RateLimitError } from '../src/errors'
import { FakeGitHub, pullPayload } from './fake'

const scope = { kind: 'installation', installationId: 77 } as const
const PULLS = 'GET /repos/{owner}/{repo}/pulls'
const params = { owner: 'acme', repo: 'widgets' }

function make(fake: FakeGitHub, options: ConstructorParameters<typeof GitHubClient>[1] = {}) {
  const clock = { now: 1_000_000, sleeps: [] as Array<number> }
  const client = new GitHubClient(fake, {
    now: () => clock.now,
    sleep: async (ms) => {
      clock.sleeps.push(ms)
      clock.now += ms
    },
    writeSpacingMs: 1000,
    retryBaseMs: 10,
    ...options,
  })
  return { client, clock }
}

describe('pagination', () => {
  it('follows Link headers across pages', async () => {
    const fake = new FakeGitHub()
    fake.pulls = [1, 2, 3, 4, 5].map((number) => pullPayload({ number }))
    const { client } = make(fake, { perPage: 2 })
    const items = await client.paginate(scope, PULLS, params, { maxPages: 10 })
    expect(items).toHaveLength(5)
    expect(fake.count(PULLS)).toBe(3)
  })

  it('fails closed instead of truncating', async () => {
    const fake = new FakeGitHub()
    fake.pulls = [1, 2, 3, 4, 5].map((number) => pullPayload({ number }))
    const { client } = make(fake, { perPage: 2 })
    await expect(client.paginate(scope, PULLS, params, { maxPages: 2 })).rejects.toMatchObject({
      code: 'pagination_limit',
    })
  })

  it('rejects a non-list response', async () => {
    const fake = new FakeGitHub()
    const { client } = make(fake)
    await expect(client.paginate(scope, 'GET /app', {}, { maxPages: 1 })).rejects.toBeInstanceOf(
      GitHubError,
    )
  })
})

describe('conditional requests', () => {
  it('revalidates with If-None-Match and reuses the cached body on 304', async () => {
    const fake = new FakeGitHub()
    const { client } = make(fake)
    const first = await client.get(scope, PULLS, params, { cache: true })
    const second = await client.get(scope, PULLS, params, { cache: true })
    expect(fake.calls[0].headers['if-none-match']).toBeUndefined()
    expect(fake.calls[1].headers['if-none-match']).toMatch(/^"/)
    expect(second.data).toEqual(first.data)
  })

  it('sees changes after the resource changes', async () => {
    const fake = new FakeGitHub()
    const { client } = make(fake)
    await client.get(scope, PULLS, params, { cache: true })
    fake.pulls.push(pullPayload({ number: 6 }))
    const next = await client.get(scope, PULLS, params, { cache: true })
    expect(next.data).toHaveLength(2)
  })

  it('never sends validators unless asked (reconciliation reads are fresh)', async () => {
    const fake = new FakeGitHub()
    const { client } = make(fake)
    await client.get(scope, PULLS, params)
    await client.get(scope, PULLS, params)
    expect(fake.calls.every((call) => call.headers['if-none-match'] === undefined)).toBe(true)
  })
})

describe('rate limits', () => {
  it('stops before the reserve is exhausted without calling the network', async () => {
    const fake = new FakeGitHub()
    fake.remaining = 5
    const { client } = make(fake, { reserve: 20 })
    await client.get(scope, 'GET /app', {})
    const before = fake.calls.length
    await expect(client.get(scope, 'GET /app', {})).rejects.toBeInstanceOf(RateLimitError)
    expect(fake.calls.length).toBe(before)
  })

  it('honors Retry-After on a secondary limit and blocks every later request until then', async () => {
    const fake = new FakeGitHub()
    const { client, clock } = make(fake)
    fake.fail(
      () => true,
      new HttpError(403, 'You have exceeded a secondary rate limit', { 'retry-after': '30' }),
    )
    await expect(client.get(scope, 'GET /app', {})).rejects.toMatchObject({ retryAfterMs: 30_000 })
    const calls = fake.calls.length
    await expect(client.get(scope, 'GET /app', {})).rejects.toBeInstanceOf(RateLimitError)
    expect(fake.calls.length).toBe(calls)
    clock.now += 31_000
    await expect(client.get(scope, 'GET /app', {})).resolves.toBeDefined()
  })

  it('treats 403 with no remaining quota as a primary limit until reset', async () => {
    const fake = new FakeGitHub()
    const { client, clock } = make(fake)
    const reset = Math.floor(clock.now / 1000) + 120
    fake.fail(
      () => true,
      new HttpError(403, 'API rate limit exceeded', {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(reset),
      }),
    )
    await expect(client.get(scope, 'GET /app', {})).rejects.toMatchObject({
      retryAfterMs: reset * 1000 - clock.now,
    })
  })

  it('does not mistake a permission 403 for a rate limit', async () => {
    const fake = new FakeGitHub()
    const { client } = make(fake)
    fake.fail(() => true, new HttpError(403, 'Resource not accessible by integration'))
    await expect(client.get(scope, 'GET /app', {})).rejects.toMatchObject({ status: 403 })
    await expect(client.get(scope, 'GET /app', {})).resolves.toBeDefined()
  })

  it('keeps app and installation budgets separate', async () => {
    const fake = new FakeGitHub()
    fake.fail(() => true, new HttpError(429, 'slow down', { 'retry-after': '60' }))
    const { client } = make(fake)
    await expect(client.get({ kind: 'app' }, 'GET /app', {})).rejects.toBeInstanceOf(RateLimitError)
    await expect(client.get(scope, PULLS, params)).resolves.toBeDefined()
  })
})

describe('retries and writes', () => {
  it('retries idempotent reads on 5xx with backoff', async () => {
    const fake = new FakeGitHub()
    const { client, clock } = make(fake)
    fake.fail(() => true, new HttpError(502, 'bad gateway'), { times: 2 })
    await expect(client.get(scope, 'GET /app', {})).resolves.toBeDefined()
    expect(fake.calls).toHaveLength(3)
    expect(clock.sleeps).toEqual([10, 20])
  })

  it('does not retry a 4xx', async () => {
    const fake = new FakeGitHub()
    const { client } = make(fake)
    fake.fail(() => true, new HttpError(404, 'nope'))
    await expect(client.get(scope, 'GET /app', {})).rejects.toMatchObject({ status: 404 })
    expect(fake.calls).toHaveLength(1)
  })

  it('never retries a write, even on a network error', async () => {
    const fake = new FakeGitHub()
    const { client } = make(fake)
    fake.fail((call) => call.route.startsWith('POST'), new HttpError(0, 'socket hang up'), {
      times: 5,
    })
    await expect(
      client.write(scope, 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
        ...params,
        issue_number: 5,
        body: 'x',
      }),
    ).rejects.toMatchObject({ status: 0, uncertain: true })
    expect(fake.writes()).toHaveLength(1)
  })

  it('spaces consecutive writes', async () => {
    const fake = new FakeGitHub()
    const { client, clock } = make(fake)
    const write = () =>
      client.write(scope, 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
        ...params,
        issue_number: 5,
        body: 'x',
      })
    await write()
    await write()
    expect(clock.sleeps).toEqual([1000])
  })

  it('serializes concurrent requests', async () => {
    const fake = new FakeGitHub()
    let active = 0
    let peak = 0
    const original = fake.request.bind(fake)
    fake.request = async (...args) => {
      active++
      peak = Math.max(peak, active)
      await new Promise((resolve) => {
        setTimeout(resolve, 2)
      })
      try {
        return await original(...args)
      } finally {
        active--
      }
    }
    const { client } = make(fake)
    await Promise.all([1, 2, 3, 4].map(() => client.get(scope, 'GET /app', {})))
    expect(peak).toBe(1)
  })
})
