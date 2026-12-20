import type { ModelLimits as LimitsSchema, ReviewCoverage as CoverageSchema } from './schemas'

// An endpoint with a fixed model is one profile. A missing window is an estimate,
// never a claim about a provider. The review-wide maxTokens is separate.
export type ModelLimits = {
  -readonly [K in keyof typeof LimitsSchema.Type]: (typeof LimitsSchema.Type)[K]
}

export const modelLimitRanges = {
  contextWindowTokens: [8192, 10_000_000],
  maxInputTokens: [4096, 10_000_000],
  maxOutputTokens: [256, 1_000_000],
} as const

export const defaultContextWindowTokens = 32_768
export const defaultMaxOutputTokens = 4096
// Keep the default reserve proportional on smaller windows. Explicit caps still
// win and a detected limit can only narrow the request, never enlarge it.
export const outputReserveFor = (window: number) =>
  Math.min(defaultMaxOutputTokens, Math.floor(window / 8))

// Do not shrink every input to make room for a worst-case reasoning turn.
// A single request can borrow free space beyond the planning reserve.
const maxReserveTokens = 16_384
export const maxReplyTokens = 65_536

/**
 * How far a reply limit may go past the reserve. An operator's value is exact. Without one, the
 * reserve may grow to `reserve` tokens (a quarter of the window at most) and a single request with
 * room in the window may ask for up to `request` tokens. Neither passes `maxReplyTokens` or a
 * maximum the provider reported. `probe` says nobody stated the provider's maximum, so a larger
 * limit than the default reserve is a try that the provider may refuse.
 */
export function replyCeilingFor(
  limits: ModelLimits,
  detected: ModelLimits = {},
  resolved = resolveModelLimits(limits, detected),
) {
  const output = resolved.maxOutputTokens
  if (limits.maxOutputTokens !== undefined) {
    return { reserve: output, request: output, probe: false } as const
  }
  const most = Math.min(
    detected.maxOutputTokens ?? Infinity,
    maxReplyTokens,
    Math.floor(resolved.contextWindowTokens / 2),
  )
  return {
    reserve: Math.max(
      output,
      Math.min(most, maxReserveTokens, Math.floor(resolved.contextWindowTokens / 4)),
    ),
    request: Math.max(output, most),
    probe: detected.maxOutputTokens === undefined,
  } as const
}

export function modelLimitsError(limits: ModelLimits): string | undefined {
  for (const k of ['contextWindowTokens', 'maxInputTokens', 'maxOutputTokens'] as const) {
    const value = limits[k]
    const [min, max] = modelLimitRanges[k]
    if (value !== undefined && (!Number.isSafeInteger(value) || value < min || value > max)) {
      return `${k} must be an integer between ${min} and ${max}`
    }
  }
  const window = limits.contextWindowTokens ?? defaultContextWindowTokens
  if (limits.maxInputTokens !== undefined && limits.maxInputTokens > window) {
    return 'Maximum input cannot exceed the context window.'
  }
  if ((limits.maxOutputTokens ?? outputReserveFor(window)) > window - 4096) {
    return 'Reserve at least 4096 tokens of the context window for input.'
  }
  return undefined
}

export function resolveModelLimits(limits: ModelLimits, detected: ModelLimits = {}) {
  const contextWindowTokens = Math.min(
    limits.contextWindowTokens ?? detected.contextWindowTokens ?? defaultContextWindowTokens,
    detected.contextWindowTokens ?? Infinity,
  )
  // A provider that states its output maximum gets a reserve that grows with the window. Without
  // that statement a larger limit could be refused, so the default stays small.
  const reserve =
    detected.maxOutputTokens === undefined
      ? outputReserveFor(contextWindowTokens)
      : Math.max(
          outputReserveFor(contextWindowTokens),
          Math.min(maxReserveTokens, Math.floor(contextWindowTokens / 8)),
        )
  const maxOutputTokens = Math.min(
    limits.maxOutputTokens ?? reserve,
    detected.maxOutputTokens ?? Infinity,
    contextWindowTokens - 4096,
  )
  const maxInputTokens = Math.min(
    limits.maxInputTokens ?? Infinity,
    detected.maxInputTokens ?? Infinity,
    contextWindowTokens - maxOutputTokens,
  )
  const source =
    limits.contextWindowTokens !== undefined &&
    limits.contextWindowTokens <= (detected.contextWindowTokens ?? Infinity)
      ? 'manual'
      : detected.contextWindowTokens !== undefined
        ? 'detected'
        : 'assumed'
  return { contextWindowTokens, maxInputTokens, maxOutputTokens, source } as const
}

export type ReviewCoverage = typeof CoverageSchema.Type

/** A contradictory ledger must never authorize publication. Older runs have no ledger. */
export function hasCompleteCoverage(result: { complete: boolean; coverage?: ReviewCoverage }) {
  const c = result.coverage
  if (!result.complete || !c) {
    return result.complete
  }
  return (
    [c.groupsPlanned, c.filesPlanned, c.changedLines].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) &&
    (c.unverified ?? 0) === 0 &&
    c.groupsCompleted === c.groupsPlanned &&
    c.filesCompleted === c.filesPlanned &&
    c.reviewedLines === c.changedLines &&
    (c.filesPlanned === 0 ? c.groupsPlanned === 0 && c.changedLines === 0 : c.groupsPlanned > 0)
  )
}
