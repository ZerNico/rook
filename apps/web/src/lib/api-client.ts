/**
 * The Effect side of the Rook API client. It is only ever loaded through `./api`, so `effect`
 * and the shared contract stay out of the entry bundle until the first request.
 *
 * Every call goes through `HttpApiClient` built from the shared `RookApi` contract: paths,
 * methods, request fields and response shapes come from `@rook/api`, and a response that does
 * not match its schema is rejected rather than trusted.
 */
import { Cause, Effect, Exit, Option, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from 'effect/http'
import { HttpApiClient } from 'effect/http-api'
import { EventFrame, RookApi, eventsPath, isApiFailure } from '@rook/api'
import {
  ApiError,
  CONTRACT_MESSAGE,
  NETWORK_MESSAGE,
  UNREADABLE_MESSAGE,
  requestFailedMessage,
} from './api-error'

export { eventsPath }

/** Credentials live in HTTP-only session cookies; nothing is stored client side. */
const requestInit = { credentials: 'same-origin', cache: 'no-store' } satisfies RequestInit

const pathOf = (url: string) => new URL(url, 'http://rook.invalid').pathname

const make = (onUnauthorized: () => void) => {
  // Sign-in and setup answer 401 for a wrong password, which is not a lost session.
  const paths = HttpApiClient.urlBuilder(RookApi).rook
  const anonymousPaths = new Set([paths.login(), paths.setup()])

  return HttpApiClient.make(RookApi, {
    transformClient: (client) =>
      client.pipe(
        HttpClient.mapRequest(HttpClientRequest.acceptJson),
        HttpClient.tap((response) =>
          Effect.sync(() => {
            if (response.status === 401 && !anonymousPaths.has(pathOf(response.request.url))) {
              onUnauthorized()
            }
          }),
        ),
      ),
  }).pipe(Effect.provide(FetchHttpClient.layer))
}

export type RookClient = Effect.Success<ReturnType<typeof make>>

let client: Promise<RookClient> | undefined

const clientFor = (onUnauthorized: () => void) =>
  (client ??= Effect.runPromise(make(onUnauthorized)))

const abortError = (signal: AbortSignal | undefined) =>
  signal?.reason instanceof DOMException && signal.reason.name === 'AbortError'
    ? signal.reason
    : new DOMException('The request was aborted.', 'AbortError')

/** Maps every failure shape to an `ApiError` with a message that is safe to show. */
export function toApiError(failure: unknown): ApiError {
  if (isApiFailure(failure)) {
    return new ApiError(failure.status, failure.error)
  }
  if (HttpClientError.isHttpClientError(failure)) {
    const status = failure.response?.status
    if (status === undefined) {
      return failure.reason._tag === 'TransportError'
        ? new ApiError(0, NETWORK_MESSAGE)
        : new ApiError(500, 'The request could not be sent.')
    }
    return new ApiError(status, status >= 400 ? requestFailedMessage(status) : UNREADABLE_MESSAGE)
  }
  if (Schema.isSchemaError(failure)) {
    // The body, or a payload we were about to send, did not match the shared contract.
    return new ApiError(502, CONTRACT_MESSAGE)
  }
  return new ApiError(500, 'Something went wrong.')
}

export async function run<A>(
  call: (client: RookClient) => Effect.Effect<A, unknown>,
  options: { readonly signal?: AbortSignal | undefined; readonly onUnauthorized: () => void },
): Promise<A> {
  const { signal } = options
  if (signal?.aborted) {
    throw abortError(signal)
  }
  const api = await clientFor(options.onUnauthorized)
  const exit = await Effect.runPromiseExit(
    call(api).pipe(Effect.provideService(FetchHttpClient.RequestInit, requestInit)),
    { signal },
  )
  if (Exit.isSuccess(exit)) {
    return exit.value
  }
  if (Cause.hasInterruptsOnly(exit.cause)) {
    throw abortError(signal)
  }
  const failure = Cause.findErrorOption(exit.cause)
  throw toApiError(Option.isSome(failure) ? failure.value : undefined)
}

const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(EventFrame))

/** One SSE message: anything that is not a contract frame is dropped. */
export const decodeEventFrame = (data: string): EventFrame | undefined =>
  Option.getOrUndefined(decodeFrame(data))
