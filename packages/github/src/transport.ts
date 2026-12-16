import { createAppAuth } from '@octokit/auth-app'
import { Octokit } from '@octokit/core'
import { RequestError } from '@octokit/request-error'
import { HttpError, errorMessage } from './errors'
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

export type Scope = { kind: 'app' } | { kind: 'installation'; installationId: number }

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
  const installations = new Map<number, Octokit>()

  function kitFor(scope: Scope): Octokit {
    if (scope.kind === 'app') {
      return app
    }
    let kit = installations.get(scope.installationId)
    if (!kit) {
      kit = new Octokit({
        authStrategy: createAppAuth,
        auth: { ...base, installationId: scope.installationId },
        userAgent: USER_AGENT,
        baseUrl,
      })
      installations.set(scope.installationId, kit)
    }
    return kit
  }

  return {
    async request(scope, route, params, headers, signal) {
      try {
        const res = await kitFor(scope).request(route, {
          ...params,
          headers,
          request: { signal: timeoutSignal(signal) },
        })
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
        const res = await app.request('POST /app/installations/{installation_id}/access_tokens', {
          installation_id: installationId,
          repository_ids: [repositoryId],
          permissions: { contents: 'read' },
          request: { signal: timeoutSignal() },
        })
        const token: unknown = res.data.token
        if (typeof token !== 'string' || token.length === 0) {
          throw new HttpError(500, 'GitHub returned no installation token')
        }
        return token
      } catch (error) {
        throw toHttpError(error)
      }
    },

    async revokeToken(token) {
      const kit = new Octokit({ auth: token, userAgent: USER_AGENT, baseUrl })
      await kit.request('DELETE /installation/token', { request: { signal: timeoutSignal() } })
    },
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
