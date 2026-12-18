// The only model runtime: Effect AI with the OpenAI-compatible Chat Completions adapter.
import { OpenAiClient, OpenAiLanguageModel } from '@effect/ai-openai-compat'
import { modelLimitsError, replyCeilingFor, resolveModelLimits } from '@rook/core'
import type { ModelLimits } from '@rook/core'
import { Effect, Layer, Redacted } from 'effect'
import { FetchHttpClient } from 'effect/http'

/** One provider route with a fixed model. Manual limits win; detected limits can only lower them. */
export interface ModelConfig extends ModelLimits {
  baseUrl: string
  model: string
  apiKey?: string
  /** Limits reported by the configured provider itself, never by a third-party catalog. */
  detectedLimits?: ModelLimits
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError'
}

/** Validate and normalize a provider base URL (e.g. https://api.example.com/v1). */
export const normalizeBaseUrl = (raw: string) => {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new ConfigError('Provider base URL is not a valid URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ConfigError('Provider base URL must use http or https')
  }
  if (url.username || url.password) {
    throw new ConfigError('Provider base URL must not contain credentials')
  }
  if (url.search || url.hash) {
    throw new ConfigError('Provider base URL must not contain a query or fragment')
  }
  return url
    .toString()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/, '')
}

/** Only the operator-set fields; detected values are clamped by resolution, not rejected. */
const manualLimits = (config: ModelConfig): ModelLimits => ({
  contextWindowTokens: config.contextWindowTokens,
  maxInputTokens: config.maxInputTokens,
  maxOutputTokens: config.maxOutputTokens,
})

/** Effective per-request limits for this route. Throws ConfigError on invalid operator limits. */
export const modelLimits = (config: ModelConfig) => {
  const error = modelLimitsError(manualLimits(config))
  if (error) {
    throw new ConfigError(error)
  }
  return resolveModelLimits(manualLimits(config), config.detectedLimits)
}

/** How far a reply may grow past the reserve when one is cut at the limit. */
export const replyCeiling = (config: ModelConfig) =>
  replyCeilingFor(manualLimits(config), config.detectedLimits, modelLimits(config))

/** Validate a configuration before any request: URL, model name and limits. */
export const checkModelConfig = (config: ModelConfig) => {
  normalizeBaseUrl(config.baseUrl)
  if (!config.model.trim()) {
    throw new ConfigError('A model name is required')
  }
  return modelLimits(config)
}

export const modelLayer = (config: ModelConfig) => {
  const limits = checkModelConfig(config)
  const client = OpenAiClient.layer({
    apiUrl: normalizeBaseUrl(config.baseUrl),
    apiKey: config.apiKey ? Redacted.make(config.apiKey) : undefined,
  }).pipe(Layer.provide(FetchHttpClient.layer))
  // Every request carries the output cap (sent as max_tokens), so input + output fits the window.
  return Layer.provide(
    OpenAiLanguageModel.model(config.model.trim(), { max_output_tokens: limits.maxOutputTokens }),
    client,
  )
}

/** Send this reply limit with the requests of `effect`, in place of the one the layer was built with. */
export const withReplyLimit = (tokens: number) =>
  OpenAiLanguageModel.withConfigOverride({ max_output_tokens: tokens })

/**
 * Provide the configured model. Redirects are refused so code and keys only ever go to the
 * configured endpoint; the fetch client reads these options per request from the fiber context.
 */
export const withModel =
  (config: ModelConfig) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(modelLayer(config)),
      Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: 'error',
        credentials: 'omit',
      }),
    )

/** A short, secret-free description of a failure. */
export const describeError = (error: unknown, secret?: string) => {
  let message =
    error instanceof Error
      ? error.message
      : typeof error === 'object' && error !== null && 'message' in error
        ? String(error.message)
        : String(error)
  if (secret) {
    message = message.split(secret).join('[redacted]')
  }
  message = message.replaceAll(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer [redacted]')
  return message.split('\n').slice(0, 4).join(' ').slice(0, 400)
}
