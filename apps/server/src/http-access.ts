/**
 * Request access policy shared by the typed JSON API, the SSE stream and the static
 * routes: who is calling, same-origin checks, login throttling and response headers.
 */
import { Context, Effect, Option } from 'effect'
import type { SchemaIssue } from 'effect'
import type { HttpServerRequest } from 'effect/http'
import { HttpServerResponse } from 'effect/http'
import type { Identity } from './app'
import type { LocalAuth } from './auth'
import { cidrContains } from './config'
import type { ServerConfig } from './config'

// form-action allows the one top-level POST of a GitHub App manifest to github.com.
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://github.com",
}

export const withSecurity = (response: HttpServerResponse.HttpServerResponse) =>
  HttpServerResponse.setHeaders(response, SECURITY_HEADERS)

/** `{error}` response for paths that never reach a typed handler. */
export const errorResponse = (status: number, error: string) =>
  withSecurity(
    HttpServerResponse.jsonUnsafe({ error }, { status, headers: { 'cache-control': 'no-store' } }),
  )

export const MUTATIONS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** Largest accepted JSON request body. */
export const MAX_BODY_BYTES = 64 * 1024

export const peerOf = (request: HttpServerRequest.HttpServerRequest) =>
  Option.getOrUndefined(request.remoteAddress)

/** Fetch-style headers for Better Auth. */
export const webHeaders = (request: HttpServerRequest.HttpServerRequest) => {
  const headers = new Headers()
  for (const [key, value] of Object.entries(request.headers)) {
    if (typeof value === 'string') {
      headers.set(key, value)
    }
  }
  return headers
}

/** Raw header values, detecting duplicates that Node would otherwise join. */
const distinctHeader = (
  request: HttpServerRequest.HttpServerRequest,
  name: string,
): Array<string> => {
  const source = request.source as
    | { headersDistinct?: Record<string, Array<string> | undefined> }
    | undefined
  const distinct = source?.headersDistinct?.[name]
  if (distinct) {
    return distinct
  }
  const value = request.headers[name]
  return value === undefined ? [] : [value]
}

export const sameOrigin = (
  config: ServerConfig,
  request: HttpServerRequest.HttpServerRequest,
): boolean => {
  const origin = request.headers.origin
  const host = request.headers.host
  if (origin) {
    if (config.origins.includes(origin)) {
      return true
    }
    try {
      return host !== undefined && new URL(origin).host === host
    } catch {
      return false
    }
  }
  // Browsers that omit Origin still send Fetch Metadata on modern versions.
  return request.headers['sec-fetch-site'] === 'same-origin'
}

export type Gate =
  | { readonly ok: true; readonly identity?: Identity; readonly setupPending: boolean }
  | { readonly ok: false; readonly status: number; readonly message: string }

/** Resolve who is calling. Trusted-proxy mode never falls back to local auth. */
export const makeGate =
  (config: ServerConfig, localAuth: LocalAuth | undefined) =>
  (request: HttpServerRequest.HttpServerRequest): Effect.Effect<Gate> =>
    Effect.gen(function* () {
      if (config.auth.mode === 'trusted-proxy') {
        if (!cidrContains(config.auth.trustedProxies, peerOf(request))) {
          return {
            ok: false,
            status: 403,
            message: 'Direct access is not allowed. Use the configured proxy.',
          }
        }
        const values = distinctHeader(request, config.auth.userHeader)
        if (values.length !== 1) {
          return {
            ok: false,
            status: 401,
            message: values.length === 0 ? 'Missing proxy identity' : 'Ambiguous proxy identity',
          }
        }
        const user = values[0].trim()
        if (!user || user.includes(',') || !config.auth.allowedUsers.includes(user)) {
          return { ok: false, status: 403, message: 'This user is not allowed to access Rook' }
        }
        return { ok: true, identity: { username: user }, setupPending: false }
      }
      if (!localAuth) {
        return { ok: true, setupPending: false }
      }
      const session = yield* Effect.promise(() =>
        localAuth.session(webHeaders(request)).catch(() => undefined),
      )
      return {
        ok: true,
        setupPending: !localAuth.hasAdmin(),
        ...(session ? { identity: { username: session.username } } : null),
      }
    })

/** The caller as resolved by the API middleware, before any payload is decoded. */
export class Access extends Context.Service<
  Access,
  { readonly identity: Identity | undefined; readonly setupPending: boolean }
>()('rook/server/Access') {}

/** Login throttling per peer address (local mode). */
export class Throttle {
  private failures = new Map<string, { count: number; reset: number }>()
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}
  retryAfter(key: string) {
    const entry = this.failures.get(key)
    return entry && entry.count >= this.limit
      ? Math.max(0, Math.ceil((entry.reset - Date.now()) / 1000))
      : 0
  }
  fail(key: string) {
    const entry = this.failures.get(key)
    if (!entry || entry.reset < Date.now()) {
      this.failures.set(key, { count: 1, reset: Date.now() + this.windowMs })
    } else {
      entry.count++
    }
  }
  clear(key: string) {
    this.failures.delete(key)
  }
}

/** A `message` annotation written by the schema author, never one derived from input. */
const authored = (issue: SchemaIssue.Issue): string | undefined => {
  const annotations = (() => {
    switch (issue._tag) {
      case 'Filter':
        return issue.filter.annotations
      case 'MissingKey':
      case 'InvalidValue':
      case 'Forbidden':
        return issue.annotations
      case 'InvalidType':
      case 'UnexpectedKey':
      case 'OneOf':
      case 'AnyOf':
      case 'Encoding':
        return issue.ast.annotations
      default:
        return undefined
    }
  })()
  const message = annotations?.message
  return typeof message === 'string' ? message : undefined
}

const describePath = (path: ReadonlyArray<PropertyKey>) =>
  path.map((key) => String(key).slice(0, 64)).join('.')

/**
 * Render a request decoding failure as one short sentence. Effect's default formatter
 * quotes the rejected input, which may be a password or key, so only authored messages
 * and property paths are used here. Field messages are written relative to the field
 * (`must be a string`) and prefixed with its path; the outermost message wins.
 */
export const describeIssue = (issue: SchemaIssue.Issue): string => {
  const visit = (
    current: SchemaIssue.Issue,
    path: ReadonlyArray<PropertyKey>,
  ): { message: string | undefined; path: ReadonlyArray<PropertyKey>; missing: boolean } => {
    const own = authored(current)
    switch (current._tag) {
      case 'Pointer':
        return visit(current.issue, [...path, ...current.path])
      case 'Filter':
      case 'Encoding': {
        const inner = visit(current.issue, path)
        return own ? { ...inner, message: own } : inner
      }
      case 'Composite':
      case 'AnyOf': {
        const first = current.issues[0]
        if (first === undefined) {
          return { message: own, path, missing: false }
        }
        const inner = visit(first, path)
        return { ...inner, message: own ?? inner.message }
      }
      default:
        return { message: own, path, missing: current._tag === 'MissingKey' }
    }
  }
  const found = visit(issue, [])
  const subject = describePath(found.path)
  if (found.message) {
    return subject ? `${subject} ${found.message}` : found.message
  }
  if (!subject) {
    return 'Expected a JSON object'
  }
  return `${subject} ${found.missing ? 'is required' : 'is invalid'}`
}
