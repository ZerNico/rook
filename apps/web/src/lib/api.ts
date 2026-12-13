/**
 * Same-origin client for the Rook API (see CONTRACT.md). Requests are typed by the shared
 * `@rook/api` contract and sent by Effect's `HttpApiClient`; that code lives in `./api-client`
 * and is imported on first use so the entry bundle stays small.
 */
import type { Effect } from 'effect'
import { ApiError, NETWORK_MESSAGE } from './api-error'
import type { RookClient, decodeEventFrame, eventsPath, run } from './api-client'

export { ApiError }

interface ApiClientModule {
  readonly run: typeof run
  readonly decodeEventFrame: typeof decodeEventFrame
  readonly eventsPath: typeof eventsPath
}

let onUnauthorized: (() => void) | undefined

/** Called once when any request is rejected with 401 so the shell can return to sign-in. */
export function setUnauthorizedHandler(fn: (() => void) | undefined) {
  onUnauthorized = fn
}

const notifyUnauthorized = () => onUnauthorized?.()

let loading: Promise<ApiClientModule> | undefined
let loaded: ApiClientModule | undefined

export function loadApiClient(): Promise<ApiClientModule> {
  loading ??= import('./api-client').then(
    (module) => (loaded = module),
    () => {
      loading = undefined
      throw new ApiError(0, NETWORK_MESSAGE)
    },
  )
  return loading
}

/** The client module once a request (or `loadApiClient`) has finished loading it. */
export const loadedApiClient = (): ApiClientModule | undefined => loaded

/** Runs one typed call, for example `rook((c) => c.rook.status(), signal)`. */
export async function rook<A>(
  call: (client: RookClient) => Effect.Effect<A, unknown>,
  signal?: AbortSignal,
): Promise<A> {
  const module = await loadApiClient()
  return module.run(call, { signal, onUnauthorized: notifyUnauthorized })
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  return 'Something went wrong.'
}
