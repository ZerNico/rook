/**
 * Typed handlers for the shared `RookApi` contract and the router middleware that
 * guards them. The middleware runs before any params or payload are decoded.
 */
import { apiFailure, RookApi } from '@rook/api'
import type { ApiFailure } from '@rook/api'
import { ByteSize, Effect, Layer } from 'effect'
import {
  Cookies,
  HttpEffect,
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from 'effect/http'
import { HttpApiBuilder, HttpApiError } from 'effect/http-api'
import { safeMessage } from './app'
import type { HttpError } from './app'
import type { Rook } from './app'
import { AuthError } from './auth'
import type { LocalAuth } from './auth'
import type { ServerConfig } from './config'
import {
  Access,
  describeIssue,
  errorResponse,
  MAX_BODY_BYTES,
  MUTATIONS,
  peerOf,
  sameOrigin,
  Throttle,
  webHeaders,
  withSecurity,
} from './http-access'
import type { Gate } from './http-access'

/** Endpoints anyone may call; every other API route requires an identity. */
const endpoints = RookApi.groups.rook.endpoints
const PUBLIC_ROUTES: ReadonlySet<string> = new Set(
  [endpoints.status, endpoints.setup, endpoints.login, endpoints.logout].map(
    ({ method, path }) => `${method} ${path}`,
  ),
)

class Rejected {
  constructor(readonly response: HttpServerResponse.HttpServerResponse) {}
}

const isJsonObject = (text: string) => {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
  } catch {
    return false
  }
}

const reject = (status: number, error: string) =>
  Effect.fail(new Rejected(errorResponse(status, error)))

/**
 * Validate a mutation body before the typed decoder sees it: JSON content type,
 * 64 KiB limit and a JSON object (an empty body is not one). The body is cached by
 * the request, so the decoder reads the same bytes without a second limit.
 */
const preflightBody = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const type = request.headers['content-type'] ?? ''
    if (type.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      return yield* reject(415, 'Use Content-Type: application/json')
    }
    const text = yield* request.text.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
      Effect.catch(() => reject(413, 'Request body is too large or unreadable')),
    )
    if (!isJsonObject(text)) {
      return yield* reject(400, 'Expected a JSON object')
    }
  })

/**
 * Typed routes encode their own failures; what reaches here is a decoding failure
 * (reported by Effect as a defect) or a bug. Neither may expose internals.
 */
const fromDefect = (defect: unknown, log: Rook['deps']['log']) => {
  if (HttpApiError.HttpApiSchemaError.is(defect)) {
    if (defect.kind !== 'Body' && defect.kind !== 'ResponseHeaders') {
      return errorResponse(400, describeIssue(defect.cause.issue))
    }
    log('error', `response did not match the API contract (${defect.kind})`)
    return errorResponse(500, 'Internal error')
  }
  log('error', `request failed: ${safeMessage(defect)}`)
  return errorResponse(500, 'Internal error')
}

export interface ApiDeps {
  readonly config: ServerConfig
  readonly rook: Rook
  readonly localAuth: LocalAuth | undefined
  readonly gate: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<Gate>
}

/**
 * Access gate for typed routes: trusted proxy or session, authentication, same-origin
 * and body checks for every mutation including DELETE, then security headers.
 */
const accessMiddleware = (deps: ApiDeps) => {
  /** Everything that must pass before a typed route decodes anything. */
  const admit = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const { route: matched } = yield* HttpRouter.RouteContext
    const access = yield* deps.gate(request)
    if (!access.ok) {
      return yield* reject(access.status, access.message)
    }
    if (!PUBLIC_ROUTES.has(`${matched.method} ${matched.path}`) && !access.identity) {
      return yield* reject(401, 'Sign in required')
    }
    if (MUTATIONS.has(request.method)) {
      if (!sameOrigin(deps.config, request)) {
        return yield* reject(403, 'Cross-origin request rejected')
      }
      yield* preflightBody(request)
    }
    return access
  })

  return HttpRouter.middleware<{ provides: Access }>()((route) =>
    Effect.gen(function* () {
      const access = yield* admit.pipe(Effect.catch((error) => Effect.succeed(error.response)))
      if (HttpServerResponse.isHttpServerResponse(access)) {
        return access
      }
      const response = yield* route.pipe(
        Effect.provideService(Access, {
          identity: access.identity,
          setupPending: access.setupPending,
        }),
        Effect.catchDefect((defect) => Effect.succeed(fromDefect(defect, deps.rook.deps.log))),
      )
      return HttpServerResponse.setHeader(withSecurity(response), 'cache-control', 'no-store')
    }),
  )
}

/** Expected application errors keep their status and message. */
const failure = (error: HttpError): ApiFailure => apiFailure(error.status, error.message)

const typed = <A, R>(effect: Effect.Effect<A, HttpError, R>) => Effect.mapError(effect, failure)

const authCall = <A>(f: () => Promise<A>) =>
  Effect.tryPromise({
    try: f,
    catch: (error): ApiFailure =>
      error instanceof AuthError
        ? apiFailure(error.status, error.message)
        : apiFailure(500, 'Authentication failed'),
  })

/** Forward Better Auth's Set-Cookie headers on the typed response. */
const forwardCookies = (headers: Headers) => {
  const cookies = Cookies.fromSetCookie(headers.getSetCookie())
  return Cookies.isEmpty(cookies)
    ? Effect.void
    : HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(HttpServerResponse.mergeCookies(response, cookies)),
      )
}

const handlers = (deps: ApiDeps) => {
  const { rook, localAuth } = deps
  const throttle = new Throttle(10, 5 * 60_000)

  const localOnly = Effect.suspend(() =>
    localAuth
      ? Effect.succeed(localAuth)
      : Effect.fail(apiFailure(400, 'Sign-in is managed by the trusted proxy')),
  )

  const throttled = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
    const key = peerOf(request) ?? 'unknown'
    const seconds = throttle.retryAfter(key)
    if (seconds > 0) {
      return yield* Effect.fail(
        apiFailure(429, `Too many attempts. Try again in ${seconds} seconds.`),
      )
    }
    return key
  })

  const signedIn = Effect.fnUntraced(function* (username: string, headers: Headers) {
    yield* forwardCookies(headers)
    return yield* typed(rook.status({ username }, false))
  })

  return HttpApiBuilder.group(RookApi, 'rook', (h) =>
    h.handleAll({
      status: () =>
        Effect.gen(function* () {
          const access = yield* Access
          return yield* typed(rook.status(access.identity, access.setupPending))
        }),
      setup: ({ payload, request }) =>
        Effect.gen(function* () {
          const local = yield* localOnly
          const key = yield* throttled(request)
          const headers = yield* authCall(() => local.setup(payload)).pipe(
            Effect.tapError(() => Effect.sync(() => throttle.fail(key))),
          )
          return yield* signedIn(payload.username.trim().toLowerCase(), headers)
        }),
      login: ({ payload, request }) =>
        Effect.gen(function* () {
          const local = yield* localOnly
          const key = yield* throttled(request)
          const headers = yield* authCall(() =>
            local.login({ username: payload.username, password: payload.password }),
          ).pipe(Effect.tapError(() => Effect.sync(() => throttle.fail(key))))
          throttle.clear(key)
          return yield* signedIn(payload.username.trim().toLowerCase(), headers)
        }),
      logout: ({ request }) =>
        Effect.gen(function* () {
          const local = yield* localOnly
          const headers = yield* authCall(() => local.logout(webHeaders(request)))
          yield* forwardCookies(headers)
          return yield* typed(rook.status(undefined, false))
        }),
      snapshot: () => typed(rook.snapshot),
      getSettings: () => typed(rook.settings),
      updateSettings: ({ payload }) => typed(rook.updateSettings(payload)),
      review: ({ params }) => typed(rook.review(params.id)),
      pullStatus: ({ params }) => typed(rook.pullStatus(params.id)),
      publication: ({ params }) => typed(rook.publication(params.id)),
      publishReview: ({ params, payload }) =>
        typed(rook.publishReview(params.id, payload.confirmation)),
      createPreview: ({ payload }) => typed(rook.createPreview(payload)),
      cancel: ({ params }) => typed(rook.cancel(params.id)),
      retry: ({ params }) => typed(rook.retry(params.id)),
      continueReview: ({ params }) => typed(rook.continueReview(params.id)),
      // detectedLimits is not part of the payload schema: only a provider test can set it.
      saveProvider: ({ payload }) => typed(rook.saveProvider(payload)),
      deleteProvider: ({ params }) => typed(rook.deleteProvider(params.id)),
      setDefaultProvider: ({ params }) => typed(rook.setDefaultProvider(params.id)),
      repositoryReviews: ({ params, query }) => typed(rook.repositoryReviews(params.id, query)),
      testProvider: ({ params }) => typed(rook.testProvider(params.id)),
      connectHost: ({ payload }) => typed(rook.connectHost(payload)),
      syncHostRepositories: () => typed(rook.syncRepositories),
      connectGithub: ({ payload }) => typed(rook.connectGithub(payload.appId, payload.privateKey)),
      syncRepositories: () => typed(rook.syncRepositories),
      getRepositoryDefaults: () => typed(rook.repositoryDefaults),
      setRepositoryDefaults: ({ payload }) => typed(rook.setRepositoryDefaults(payload)),
      // The Origin header already passed the same-origin check in the access middleware.
      enableHostWebhook: ({ request }) => typed(rook.enableWebhook(request.headers.origin)),
      startGithubRegistration: ({ payload, request }) =>
        Effect.gen(function* () {
          const { identity } = yield* Access
          if (!identity) {
            return yield* Effect.fail(apiFailure(401, 'Sign in required'))
          }
          return yield* typed(rook.startRegistration(identity, request.headers.origin, payload))
        }),
      finishGithubRegistration: ({ payload }) =>
        Effect.gen(function* () {
          const { identity } = yield* Access
          if (!identity) {
            return yield* Effect.fail(apiFailure(401, 'Sign in required'))
          }
          return yield* typed(rook.finishRegistration(identity, payload.code, payload.state))
        }),
      pulls: ({ params }) => typed(rook.pulls(params.id)),
      setDescriptionSummary: ({ params, payload }) =>
        typed(
          rook.setDescriptionSummary(
            params.id,
            payload.descriptionSummary,
            payload.summaryDisabled,
          ),
        ),
      setRepositoryProgress: ({ params, payload }) =>
        typed(rook.setRepositoryProgress(params.id, payload)),
      setThreadResolution: ({ params, payload }) =>
        typed(rook.setThreadResolution(params.id, payload.resolveAddressed)),
      setReplyInThreads: ({ params, payload }) =>
        typed(rook.setReplyInThreads(params.id, payload.replyInThreads)),
      setApproveLearnings: ({ params, payload }) =>
        typed(rook.setApproveLearnings(params.id, payload.approveLearnings)),
      threadReplies: ({ params }) => typed(rook.threadReplies(params.id)),
      learnings: ({ params }) => typed(rook.learnings(params.id)),
      updateLearning: ({ params, payload }) =>
        typed(rook.updateLearning(params.id, params.learningId, payload)),
      deleteLearning: ({ params }) => typed(rook.deleteLearning(params.id, params.learningId)),
      setRepositoryFlags: ({ params, payload }) =>
        typed(rook.setRepositoryFlags(params.id, payload.enabled, payload.publish)),
      setBaseBranches: ({ params, payload }) =>
        typed(rook.setBaseBranches(params.id, payload.baseBranches)),
      setSkipRules: ({ params, payload }) =>
        typed(rook.setSkipRules(params.id, payload.authors, payload.titleKeywords)),
      setPathFilters: ({ params, payload }) =>
        typed(rook.setPathFilters(params.id, payload.pathFilters)),
    }),
  )
}

/** Router layer with every `RookApi` endpoint behind the access middleware. */
export const apiRoutes = (deps: ApiDeps) =>
  HttpApiBuilder.layer(RookApi).pipe(
    Layer.provide(handlers(deps)),
    Layer.provide(accessMiddleware(deps).layer),
  )
