import { GitHubError, HttpError, RateLimitError } from './errors'
import type { Params, RawResponse, Scope, Transport } from './transport'
import { isRec } from './validate'

export interface ClientOptions {
  now: () => number
  sleep: (ms: number) => Promise<void>
  /** Refuse requests when fewer than this many requests remain in the current window. */
  reserve: number
  /** GitHub asks for at least one second between mutating requests. */
  writeSpacingMs: number
  /** Extra attempts for idempotent reads after a network error or 5xx. Writes are never retried. */
  readRetries: number
  retryBaseMs: number
  etagCacheSize: number
  perPage: number
}

export const defaultClientOptions: ClientOptions = {
  now: () => Date.now(),
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms)
    }),
  reserve: 20,
  writeSpacingMs: 1000,
  readRetries: 2,
  retryBaseMs: 500,
  etagCacheSize: 500,
  perPage: 100,
}

interface Bucket {
  remaining?: number
  resetAtMs?: number
  blockedUntilMs?: number
  lastWriteAtMs?: number
}

export interface GetOptions {
  /** Use If-None-Match with a bounded in-memory ETag cache. Never use for reconciliation reads. */
  cache?: boolean
  signal?: AbortSignal
}

export interface PaginateOptions extends GetOptions {
  extract?: (data: unknown) => ReadonlyArray<unknown> | undefined
  maxPages: number
}

const SECONDARY_LIMIT_DEFAULT_MS = 60_000

function bucketKey(scope: Scope): string {
  return scope.kind === 'app' ? 'app' : `installation:${scope.installationId}`
}

function stableParams(params: Params): string {
  return JSON.stringify(
    Object.keys(params)
      .sort()
      .map((key) => [key, params[key]]),
  )
}

/**
 * A guarded GitHub client: sequential requests, pagination, conditional GETs, rate-limit
 * accounting and write spacing on top of a `Transport`. It never retries a write.
 */
export class GitHubClient {
  private readonly options: ClientOptions
  private readonly buckets = new Map<string, Bucket>()
  private readonly etags = new Map<string, { etag: string; response: RawResponse }>()
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly transport: Transport,
    options: Partial<ClientOptions> = {},
  ) {
    this.options = { ...defaultClientOptions, ...options }
  }

  async get(
    scope: Scope,
    route: string,
    params: Params = {},
    options: GetOptions = {},
  ): Promise<RawResponse> {
    return this.serial(() => this.send(scope, route, params, options, true))
  }

  /** A single mutating request: serialized, spaced, never retried. */
  async write(
    scope: Scope,
    route: string,
    params: Params = {},
    options: { signal?: AbortSignal; ifMatch?: string } = {},
  ): Promise<RawResponse> {
    return this.serial(async () => {
      const bucket = this.bucket(scope)
      const wait =
        bucket.lastWriteAtMs === undefined
          ? 0
          : this.options.writeSpacingMs - (this.options.now() - bucket.lastWriteAtMs)
      if (wait > 0) {
        await this.options.sleep(wait)
      }
      try {
        return await this.send(scope, route, params, options, false)
      } finally {
        bucket.lastWriteAtMs = this.options.now()
      }
    })
  }

  async paginate(
    scope: Scope,
    route: string,
    params: Params,
    options: PaginateOptions,
  ): Promise<Array<unknown>> {
    const perPage = this.options.perPage
    const items: Array<unknown> = []
    for (let page = 1; page <= options.maxPages; page++) {
      const response = await this.get(scope, route, { ...params, per_page: perPage, page }, options)
      const chunk = options.extract
        ? options.extract(response.data)
        : Array.isArray(response.data)
          ? response.data
          : undefined
      if (chunk === undefined) {
        throw new GitHubError('invalid_response', 'Unexpected GitHub response: expected a list')
      }
      items.push(...chunk)
      const link = response.headers.link
      const hasNext = link === undefined ? chunk.length >= perPage : /rel="next"/.test(link)
      if (!hasNext) {
        return items
      }
    }
    // Fail closed rather than hand back a silently truncated list.
    throw new GitHubError('pagination_limit', `More than ${options.maxPages} pages for ${route}`)
  }

  // --- internals ---

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task)
    this.queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private bucket(scope: Scope): Bucket {
    const key = bucketKey(scope)
    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = {}
      this.buckets.set(key, bucket)
    }
    return bucket
  }

  private guard(bucket: Bucket): void {
    const now = this.options.now()
    if (bucket.blockedUntilMs !== undefined) {
      if (bucket.blockedUntilMs > now) {
        throw new RateLimitError(bucket.blockedUntilMs - now)
      }
      bucket.blockedUntilMs = undefined
    }
    if (bucket.resetAtMs !== undefined && bucket.resetAtMs <= now) {
      bucket.remaining = undefined
      bucket.resetAtMs = undefined
    }
    if (bucket.remaining !== undefined && bucket.remaining <= this.options.reserve) {
      throw new RateLimitError(Math.max(1000, (bucket.resetAtMs ?? now) - now))
    }
  }

  private observe(bucket: Bucket, headers: Record<string, string>): void {
    const remaining = Number(headers['x-ratelimit-remaining'])
    const reset = Number(headers['x-ratelimit-reset'])
    if (headers['x-ratelimit-remaining'] !== undefined && Number.isFinite(remaining)) {
      bucket.remaining = remaining
      if (Number.isFinite(reset)) {
        bucket.resetAtMs = reset * 1000
      }
    }
  }

  /** Returns how long to stay away when the error is a primary or secondary rate limit. */
  private rateLimitDelay(error: HttpError): number | undefined {
    const now = this.options.now()
    const retryAfter = Number(error.headers['retry-after'])
    if (
      Number.isFinite(retryAfter) &&
      retryAfter > 0 &&
      (error.status === 403 || error.status === 429)
    ) {
      return Math.max(1000, retryAfter * 1000)
    }
    const reset = Number(error.headers['x-ratelimit-reset'])
    const exhausted = error.headers['x-ratelimit-remaining'] === '0'
    if ((error.status === 403 || error.status === 429) && exhausted) {
      return Number.isFinite(reset)
        ? Math.max(1000, reset * 1000 - now)
        : SECONDARY_LIMIT_DEFAULT_MS
    }
    if (error.status === 429) {
      return SECONDARY_LIMIT_DEFAULT_MS
    }
    if (error.status === 403 && /rate limit|abuse/i.test(error.message)) {
      return SECONDARY_LIMIT_DEFAULT_MS
    }
    return undefined
  }

  private async send(
    scope: Scope,
    route: string,
    params: Params,
    options: GetOptions & { ifMatch?: string },
    idempotent: boolean,
  ): Promise<RawResponse> {
    const bucket = this.bucket(scope)
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
    }
    if (!idempotent && options.ifMatch) {
      headers['if-match'] = options.ifMatch
    }
    const cacheKey =
      idempotent && options.cache
        ? `${bucketKey(scope)}|${route}|${stableParams(params)}`
        : undefined
    const cached = cacheKey === undefined ? undefined : this.etags.get(cacheKey)
    if (cached) {
      headers['if-none-match'] = cached.etag
    }

    for (let attempt = 0; ; attempt++) {
      this.guard(bucket)
      let response: RawResponse
      try {
        response = await this.transport.request(scope, route, params, headers, options.signal)
      } catch (error) {
        if (!(error instanceof HttpError)) {
          throw error
        }
        this.observe(bucket, error.headers)
        const delay = this.rateLimitDelay(error)
        if (delay !== undefined) {
          bucket.blockedUntilMs = this.options.now() + delay
          throw new RateLimitError(delay)
        }
        if (idempotent && error.uncertain && attempt < this.options.readRetries) {
          await this.options.sleep(this.options.retryBaseMs * 2 ** attempt)
          continue
        }
        throw error
      }
      this.observe(bucket, response.headers)
      if (response.status === 304) {
        if (!cached || cacheKey === undefined) {
          throw new GitHubError('invalid_response', 'Unexpected 304 for an unconditional request')
        }
        this.touch(cacheKey, cached)
        return cached.response
      }
      const etag = response.headers.etag
      if (cacheKey !== undefined && etag !== undefined) {
        this.touch(cacheKey, { etag, response })
      }
      return response
    }
  }

  private touch(key: string, entry: { etag: string; response: RawResponse }): void {
    this.etags.delete(key)
    this.etags.set(key, entry)
    while (this.etags.size > this.options.etagCacheSize) {
      const oldest = this.etags.keys().next()
      if (oldest.done) {
        break
      }
      this.etags.delete(oldest.value)
    }
  }
}

/** Pull a named array out of an object response (e.g. `{ repositories: [...] }`). */
export function field(name: string): (data: unknown) => ReadonlyArray<unknown> | undefined {
  return (data) => {
    const value = isRec(data) ? data[name] : undefined
    return Array.isArray(value) ? value : undefined
  }
}
