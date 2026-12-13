import { modelLimitsError } from '@rook/core'
import type { ModelLimits } from '@rook/core'

type LimitFlags = Partial<Record<'context-window' | 'max-input' | 'max-output', string>>

// Both manual replay entrypoints and the CLI use the same environment variables.
// Public messages must only identify the setting, never its raw value.
export function readLimits(
  values: LimitFlags = {},
  env: NodeJS.ProcessEnv = process.env,
): ModelLimits {
  const limits: ModelLimits = {}
  for (const [field, flag, variable] of [
    ['contextWindowTokens', 'context-window', 'ROOK_MODEL_CONTEXT_WINDOW_TOKENS'],
    ['maxInputTokens', 'max-input', 'ROOK_MODEL_MAX_INPUT_TOKENS'],
    ['maxOutputTokens', 'max-output', 'ROOK_MODEL_MAX_OUTPUT_TOKENS'],
  ] as const) {
    const value = values[flag] ?? env[variable]
    if (value === undefined) {
      continue
    }
    if (!/^\d+$/.test(value)) {
      throw new Error(
        `${values[flag] === undefined ? variable : `--${flag}`} requires an integer in tokens`,
      )
    }
    limits[field] = Number(value)
  }
  const error = modelLimitsError(limits)
  if (error) {
    throw new Error(error)
  }
  return limits
}
