export type GitHubErrorCode =
  | 'invalid_input'
  | 'invalid_response'
  | 'http'
  | 'rate_limited'
  | 'pagination_limit'
  | 'stale'
  | 'ineligible'
  | 'ambiguous'
  | 'write_failed'
  | 'git'

/** Base class. Messages never contain credentials, tokens or private keys. */
export class GitHubError extends Error {
  readonly code: GitHubErrorCode
  constructor(code: GitHubErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = new.target.name
    this.code = code
  }
}

/** A non-2xx (and non-304) response, or `status: 0` when no response was received. */
export class HttpError extends GitHubError {
  readonly status: number
  readonly headers: Record<string, string>
  constructor(
    status: number,
    message: string,
    headers: Record<string, string> = {},
    options?: { cause?: unknown },
  ) {
    super('http', message, options)
    this.status = status
    this.headers = headers
  }
  /** True when GitHub may have applied the request even though we got no usable answer. */
  get uncertain(): boolean {
    return this.status === 0 || this.status === 408 || this.status >= 500
  }
}

/** A step before the request failed for now, such as getting its token. The request never went out. */
export class NotSentError extends HttpError {
  constructor(cause: HttpError) {
    super(cause.status, cause.message, cause.headers, { cause })
  }
  override get uncertain(): boolean {
    return false
  }
}

export class RateLimitError extends GitHubError {
  readonly retryAfterMs: number
  constructor(retryAfterMs: number, message?: string) {
    super(
      'rate_limited',
      message ?? `GitHub rate limit reached; retry in ${Math.ceil(retryAfterMs / 1000)}s`,
    )
    this.retryAfterMs = retryAfterMs
  }
}

/** The pull request or repository no longer matches what was reviewed. */
export class StaleError extends GitHubError {
  constructor(message: string) {
    super('stale', message)
  }
}

/** The review or pull request is not allowed to be published. */
export class IneligibleError extends GitHubError {
  constructor(message: string) {
    super('ineligible', message)
  }
}

/** GitHub state is ambiguous; nothing was (or will be) written until an operator looks. */
export class AmbiguousError extends GitHubError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('ambiguous', message, options)
  }
}

/** A write was rejected or did not land. It was not retried; a later publish reconciles first. */
export class WriteError extends GitHubError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('write_failed', message, options)
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
