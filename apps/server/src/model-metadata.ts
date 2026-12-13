import { modelLimitRanges } from '@rook/core'
import type { ModelLimits } from '@rook/core'
import { normalizeBaseUrl } from '@rook/reviewer'

// Best-effort discovery of the limits a provider reports for the configured model. Only the
// configured endpoint is contacted, and only when the operator explicitly tests the provider.

export type Fetcher = (input: string, init: RequestInit) => Promise<Response>

export const METADATA_TIMEOUT_MS = 5000
/** Large catalogs (e.g. OpenRouter) are a few MB at most; anything bigger is not read. */
export const METADATA_MAX_BYTES = 4 * 1024 * 1024

export type Json = string | number | boolean | null | Array<Json> | { readonly [key: string]: Json }
export type JsonObject = { readonly [key: string]: Json }

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

type Key = keyof ModelLimits

/**
 * The smallest valid value among the candidates a provider reported for one limit. An absent
 * (undefined/null) candidate is ignored. Any present but invalid candidate (not an integer in
 * the supported range) discards the whole field: it could be a smaller real limit, and Rook
 * never guesses or substitutes a larger one.
 */
const smallest = (key: Key, candidates: ReadonlyArray<unknown>): number | undefined => {
  const [min, max] = modelLimitRanges[key]
  let best: number | undefined
  for (const value of candidates) {
    if (value === undefined || value === null) {
      continue
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      return undefined
    }
    best = best === undefined ? value : Math.min(best, value)
  }
  return best
}

/**
 * Limits for exactly one model entry of an OpenAI-style `/models` response. Returns undefined when
 * the body is not a model list, the id is not listed, or it is listed more than once; returns an
 * object (possibly empty) for a match. Only the documented fields are read.
 */
export const parseModelLimits = (body: unknown, model: string): ModelLimits | undefined => {
  if (!isRecord(body) || !Array.isArray(body.data)) {
    return undefined
  }
  const matches = body.data.filter((entry): entry is JsonObject => {
    return isRecord(entry) && entry.id === model
  })
  const entry = matches.length === 1 ? matches[0] : undefined
  if (!entry) {
    return undefined
  }
  const top = isRecord(entry.top_provider) ? entry.top_provider : {}
  const per = isRecord(entry.per_request_limits) ? entry.per_request_limits : {}
  const contextWindowTokens = smallest('contextWindowTokens', [
    entry.context_length,
    top.context_length,
  ])
  const maxInputTokens = smallest('maxInputTokens', [entry.max_input_tokens, per.prompt_tokens])
  const maxOutputTokens = smallest('maxOutputTokens', [
    entry.max_output_tokens,
    top.max_completion_tokens,
    per.completion_tokens,
  ])
  return {
    ...(contextWindowTokens === undefined ? null : { contextWindowTokens }),
    // An input cap above the whole window never binds; do not store a contradictory pair.
    ...(maxInputTokens === undefined ||
    (contextWindowTokens !== undefined && maxInputTokens > contextWindowTokens)
      ? null
      : { maxInputTokens }),
    ...(maxOutputTokens === undefined ? null : { maxOutputTokens }),
  }
}

const readLimited = async (response: Response): Promise<string | undefined> => {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > METADATA_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    return undefined
  }
  const reader = response.body?.getReader()
  if (!reader) {
    return undefined
  }
  const chunks: Array<Uint8Array> = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    total += value.byteLength
    if (total > METADATA_MAX_BYTES) {
      await reader.cancel().catch(() => undefined)
      return undefined
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * GET `<normalized base URL>/models` and read the limits listed for the exact model. Never
 * follows redirects, sends no cookies, is bounded in time and size, and never throws: any
 * failure (unsupported endpoint, error status, bad JSON, timeout) is just "nothing detected".
 * The key goes only to the endpoint chat requests already use. Nothing from the response is
 * returned except validated numbers.
 */
export const discoverModelLimits = async (
  fetcher: Fetcher,
  config: { baseUrl: string; model: string; apiKey?: string },
): Promise<ModelLimits | undefined> => {
  try {
    const url = `${normalizeBaseUrl(config.baseUrl)}/models`
    const response = await fetcher(url, {
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
      headers: {
        accept: 'application/json',
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : null),
      },
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return undefined
    }
    const text = await readLimited(response)
    return text === undefined ? undefined : parseModelLimits(JSON.parse(text), config.model)
  } catch {
    return undefined
  }
}
