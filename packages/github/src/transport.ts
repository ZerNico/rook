import { createAppAuth } from '@octokit/auth-app'
import { Octokit } from '@octokit/core'
import { RequestError } from '@octokit/request-error'
import { HttpError, NotSentError, errorMessage } from './errors'
import { isRec } from './validate'
import type { AppConfig } from './validate'

export type ParamValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | ReadonlyArray<ParamValue>
  | { readonly [key: string]: ParamValue }

/** Request parameters: only JSON-shaped values we build ourselves. */
export type Params = Record<string, ParamValue>

export type Scope =
  | { kind: 'app' }
  | {
      kind: 'installation'
      installationId: number
      /**
       * Resolve a review thread in this repository. GitHub only allows that with `contents: write`,
       * so this one request gets its own token, limited to the repository and revoked afterwards.
       * Every other request uses a token that can't write code.
       */
      resolveIn?: number
    }

export interface RawResponse {
  status: number
  headers: Record<string, string>
  data: unknown
}

/**
 * The only seam to the network. `request` resolves for 2xx and 304 and throws `HttpError` for
 * everything else (including `status: 0` when no response arrived). Tests replace this.
 */
export interface Transport {
  request(
    scope: Scope,
    route: string,
    params: Params,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<RawResponse>
  /** Mint a short-lived token limited to one repository and `contents: read`. */
  installationToken(installationId: number, repositoryId: number): Promise<string>
  /** Best-effort revocation of an installation token. */
  revokeToken(token: string): Promise<void>
}

export type TransportFactory = (config: AppConfig) => Transport

const USER_AGENT = 'rook-github'
const REQUEST_TIMEOUT_MS = 30_000
/** How long an installation's granted permissions are remembered. */
const PERMISSIONS_MEMO_MS = 600_000
/** A new token can be refused for a moment until GitHub knows it everywhere. */
const FRESH_TOKEN_MS = 5000

/** Everything Rook uses. Its normal tokens ask for nothing else. */
const TOKEN_PERMISSIONS = ['metadata', 'contents', 'pull_requests', 'issues', 'checks']

function timeoutSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function normalizeHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!isRec(headers)) {
    return out
  }
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string') {
      out[key.toLowerCase()] = value
    } else if (typeof value === 'number') {
      out[key.toLowerCase()] = String(value)
    }
  }
  return out
}

function toHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) {
    return error
  }
  if (error instanceof RequestError) {
    const response = error.response
    if (!response) {
      // Octokit reports fetch failures (refused, reset, timeout, abort) as a 500 with no response.
      // That is "no answer", not a status from GitHub: the write may or may not have happened.
      return new HttpError(0, `GitHub request failed: ${error.message}`, {}, { cause: error })
    }
    const data: unknown = response?.data
    const detail = isRec(data) && typeof data.message === 'string' ? data.message : error.message
    return new HttpError(error.status, detail, normalizeHeaders(response?.headers), {
      cause: error,
    })
  }
  // fetch failures, timeouts, aborts: no usable response.
  return new HttpError(0, `GitHub request failed: ${errorMessage(error)}`, {}, { cause: error })
}

/** Octokit-backed transport for a private GitHub App (JWT for app routes, installation tokens otherwise). */
export function octokitTransport(config: AppConfig, baseUrl?: string): Transport {
  const base = { appId: config.appId, privateKey: config.privateKey }
  const app = new Octokit({
    authStrategy: createAppAuth,
    auth: base,
    userAgent: USER_AGENT,
    baseUrl,
  })
  const plain = new Octokit({ userAgent: USER_AGENT, baseUrl })
  const auth = createAppAuth({ ...base, request: plain.request })
  const granted = new Map<number, { at: number; permissions: Record<string, string> }>()

  /** What a normal token asks for: what the installation grants, but code only to read. */
  async function readingCode(installationId: number) {
    const known = granted.get(installationId)
    if (known && Date.now() - known.at < PERMISSIONS_MEMO_MS) {
      return known.permissions
    }
    const res = await app.request('GET /app/installations/{installation_id}', {
      installation_id: installationId,
      request: { signal: timeoutSignal() },
    })
    const live: unknown = res.data.permissions
    if (!isRec(live)) {
      throw new HttpError(500, 'GitHub returned no installation permissions')
    }
    const permissions: Record<string, string> = {}
    for (const name of TOKEN_PERMISSIONS) {
      const level = live[name]
      if (typeof level === 'string') {
        permissions[name] = name === 'contents' ? 'read' : level
      }
    }
    granted.set(installationId, { at: Date.now(), permissions })
    return permissions
  }

  async function mint(
    installationId: number,
    repositoryId: number,
    permissions: { contents: 'read' | 'write'; pull_requests?: 'write' },
  ) {
    const res = await app.request('POST /app/installations/{installation_id}/access_tokens', {
      installation_id: installationId,
      repository_ids: [repositoryId],
      permissions,
      request: { signal: timeoutSignal() },
    })
    const token: unknown = res.data.token
    if (typeof token !== 'string' || token.length === 0) {
      throw new HttpError(500, 'GitHub returned no installation token')
    }
    return token
  }

  async function revoke(token: string) {
    const kit = new Octokit({ auth: token, userAgent: USER_AGENT, baseUrl })
    await kit.request('DELETE /installation/token', { request: { signal: timeoutSignal() } })
  }

  /** Send with an installation token. A 401 did nothing, so a new token may try again. */
  async function sendWith(
    token: string,
    createdAt: number,
    route: string,
    params: Params,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await plain.request(route, {
          ...params,
          headers: { ...headers, authorization: `token ${token}` },
          request: { signal: timeoutSignal(signal) },
        })
      } catch (error) {
        const refused = error instanceof RequestError && error.status === 401
        if (!refused || Date.now() - createdAt >= FRESH_TOKEN_MS) {
          throw error
        }
        await new Promise((resolve) => {
          setTimeout(resolve, attempt * 1000)
        })
      }
    }
  }

  async function send(
    scope: Scope,
    route: string,
    params: Params,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ) {
    if (scope.kind === 'app') {
      return app.request(route, {
        ...params,
        headers,
        request: { signal: timeoutSignal(signal) },
      })
    }
    const { installationId, resolveIn } = scope
    if (resolveIn !== undefined) {
      const token = await mint(installationId, resolveIn, {
        contents: 'write',
        pull_requests: 'write',
      }).catch((error: unknown) => {
        const http = toHttpError(error)
        throw http.uncertain ? new NotSentError(http) : http
      })
      try {
        return await sendWith(token, Date.now(), route, params, headers, signal)
      } finally {
        await revoke(token).catch(() => undefined)
      }
    }
    const permissions = await readingCode(installationId)
    const { token, createdAt } = await auth({
      type: 'installation',
      installationId,
      permissions,
    }).catch((error: unknown) => {
      // A permission may have been removed since. Look again next time.
      granted.delete(installationId)
      throw error
    })
    return sendWith(token, Date.parse(createdAt), route, params, headers, signal)
  }

  return {
    async request(scope, route, params, headers, signal) {
      try {
        const res = await send(scope, route, params, headers, signal)
        return { status: res.status, headers: normalizeHeaders(res.headers), data: res.data }
      } catch (error) {
        const http = toHttpError(error)
        if (http.status === 304) {
          return { status: 304, headers: http.headers, data: undefined }
        }
        throw http
      }
    },

    async installationToken(installationId, repositoryId) {
      try {
        return await mint(installationId, repositoryId, { contents: 'read' })
      } catch (error) {
        throw toHttpError(error)
      }
    },

    revokeToken: revoke,
  }
}

/** Requests without credentials, for the one-time App manifest conversion. */
export function anonymousTransport(baseUrl?: string): Pick<Transport, 'request'> {
  const kit = new Octokit({ userAgent: USER_AGENT, baseUrl })
  return {
    async request(_scope, route, params, headers, signal) {
      try {
        const res = await kit.request(route, {
          ...params,
          headers,
          request: { signal: timeoutSignal(signal) },
        })
        return { status: res.status, headers: normalizeHeaders(res.headers), data: res.data }
      } catch (error) {
        throw toHttpError(error)
      }
    },
  }
}
