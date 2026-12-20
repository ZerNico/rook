// Operator review limits: built-in defaults < UI (SQLite) < ROOK_CONFIG_FILE < ROOK_REVIEW_* environment.
// Pure policy; callers supply environment, file contents and stored values.
import { limitRanges } from '@rook/core'
import type { ReviewLimits, ReviewSettings } from '@rook/core'
import { defaultBudget } from '@rook/reviewer'
import { parseDocument } from 'yaml'

export type LimitKey = keyof ReviewLimits

export const isLimitKey = (key: string): key is LimitKey => Object.hasOwn(limitRanges, key)

/** Environment variable for each limit. */
export const LIMIT_ENV: Record<LimitKey, string> = {
  wallSeconds: 'ROOK_REVIEW_WALL_SECONDS',
  maxRequests: 'ROOK_REVIEW_MAX_REQUESTS',
  maxToolCalls: 'ROOK_REVIEW_MAX_TOOL_CALLS',
  maxFindings: 'ROOK_REVIEW_MAX_FINDINGS',
  maxFiles: 'ROOK_REVIEW_MAX_FILES',
  maxTokens: 'ROOK_REVIEW_MAX_TOKENS',
  investigators: 'ROOK_REVIEW_INVESTIGATORS',
}

export const LIMIT_KEYS: ReadonlyArray<LimitKey> = Object.keys(LIMIT_ENV).filter(isLimitKey)

/** Build a value for every limit. */
const perLimit = <T>(f: (key: LimitKey) => T): { [K in LimitKey]: T } => ({
  wallSeconds: f('wallSeconds'),
  maxRequests: f('maxRequests'),
  maxToolCalls: f('maxToolCalls'),
  maxFindings: f('maxFindings'),
  maxFiles: f('maxFiles'),
  maxTokens: f('maxTokens'),
  investigators: f('investigators'),
})

/** Externally managed values, decoded once at startup. Never copied into SQLite. */
export interface ExternalLimits {
  readonly file: Partial<ReviewLimits>
  readonly environment: Partial<ReviewLimits>
}

export const defaultLimits = (): ReviewLimits => perLimit((key) => defaultBudget[key])

export const isValidLimit = (key: LimitKey, value: unknown): value is number => {
  const [min, max] = limitRanges[key]
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

/** Problem text naming the range, never the rejected value. */
const rangeText = (key: LimitKey) =>
  `must be an integer between ${limitRanges[key][0]} and ${limitRanges[key][1]}`

export class SettingsError extends Error {
  override readonly name = 'SettingsError'
}

/** Fields of a plain object, or undefined for anything else. */
const fields = (value: unknown): ReadonlyMap<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? new Map<string, unknown>(Object.entries(value))
    : undefined

/**
 * Strict instance YAML: `{ review: { <limit>: <integer> } }`. Unknown keys, duplicate keys,
 * tags, aliases and non-integer values are rejected. Nothing is interpolated.
 */
export const parseConfigFile = (text: string): Partial<ReviewLimits> => {
  const doc = parseDocument(text, {
    schema: 'core',
    strict: true,
    uniqueKeys: true,
    merge: false,
    prettyErrors: false,
  })
  const problem = doc.errors[0] ?? doc.warnings[0]
  if (problem) {
    const line = text.slice(0, problem.pos[0]).split('\n').length
    throw new SettingsError(`ROOK_CONFIG_FILE is not valid YAML (line ${line})`)
  }
  let value: unknown
  try {
    value = doc.toJS({ maxAliasCount: 0 })
  } catch {
    throw new SettingsError('ROOK_CONFIG_FILE must not use YAML aliases')
  }
  if (value === null || value === undefined) {
    return {}
  }
  const top = fields(value)
  if (!top) {
    throw new SettingsError('ROOK_CONFIG_FILE must be a mapping')
  }
  for (const key of top.keys()) {
    if (key !== 'review') {
      throw new SettingsError(`ROOK_CONFIG_FILE: unsupported key "${key.slice(0, 64)}"`)
    }
  }
  const raw = top.get('review')
  if (raw === undefined || raw === null) {
    return {}
  }
  const review = fields(raw)
  if (!review) {
    throw new SettingsError('ROOK_CONFIG_FILE: review must be a mapping')
  }
  const limits: Partial<ReviewLimits> = {}
  for (const [key, item] of review) {
    if (!isLimitKey(key)) {
      throw new SettingsError(`ROOK_CONFIG_FILE: unsupported key "review.${key.slice(0, 64)}"`)
    }
    if (!isValidLimit(key, item)) {
      throw new SettingsError(`ROOK_CONFIG_FILE: review.${key} ${rangeText(key)}`)
    }
    limits[key] = item
  }
  return limits
}

/** Read ROOK_CONFIG_FILE and ROOK_REVIEW_* values. Invalid values stop startup. */
export const loadExternalLimits = (
  env: Readonly<Record<string, string | undefined>>,
  readFile: (path: string) => string,
): ExternalLimits => {
  let file: Partial<ReviewLimits> = {}
  const path = env.ROOK_CONFIG_FILE
  if (path !== undefined) {
    let text: string
    try {
      text = readFile(path)
    } catch {
      throw new SettingsError('ROOK_CONFIG_FILE could not be read')
    }
    file = parseConfigFile(text)
  }
  const environment: Partial<ReviewLimits> = {}
  for (const key of LIMIT_KEYS) {
    const raw = env[LIMIT_ENV[key]]
    if (raw === undefined) {
      continue
    }
    const value = /^\s*\d{1,10}\s*$/.test(raw) ? Number(raw) : Number.NaN
    if (!isValidLimit(key, value)) {
      throw new SettingsError(`${LIMIT_ENV[key]} ${rangeText(key)}`)
    }
    environment[key] = value
  }
  return { file, environment }
}

/** Stored UI values that are no longer valid are ignored rather than enforced. */
export const decodeStored = (json: string | undefined): Partial<ReviewLimits> => {
  if (!json) {
    return {}
  }
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return {}
  }
  const limits: Partial<ReviewLimits> = {}
  for (const [key, raw] of fields(value) ?? []) {
    if (isLimitKey(key) && isValidLimit(key, raw)) {
      limits[key] = raw
    }
  }
  return limits
}

export const resolveSettings = (
  external: ExternalLimits,
  database: Partial<ReviewLimits>,
): ReviewSettings => {
  const defaults = defaultLimits()
  return perLimit((key) => {
    const env = external.environment[key]
    const file = external.file[key]
    const db = database[key]
    return env !== undefined
      ? { value: env, source: 'environment' }
      : file !== undefined
        ? { value: file, source: 'file' }
        : db !== undefined
          ? { value: db, source: 'database' }
          : { value: defaults[key], source: 'default' }
  })
}

export const effectiveLimits = (settings: ReviewSettings): ReviewLimits =>
  perLimit((key) => settings[key].value)

/**
 * Validate a PATCH body against current settings. Returns the accepted values, or a status and
 * message: 400 for unknown or invalid fields, 409 for fields managed by file or environment.
 */
export const validatePatch = (
  body: unknown,
  current: ReviewSettings,
):
  | { ok: true; values: Partial<ReviewLimits>; reset?: Array<LimitKey> }
  | { ok: false; status: number; message: string } => {
  const entries = fields(body)
  if (!entries || entries.size === 0) {
    return { ok: false, status: 400, message: 'No settings to update' }
  }
  const values: Partial<ReviewLimits> = {}
  const reset: Array<LimitKey> = []
  for (const [key, raw] of entries) {
    if (!isLimitKey(key)) {
      return { ok: false, status: 400, message: `Unknown setting "${key.slice(0, 64)}"` }
    }
    if (raw !== null && !isValidLimit(key, raw)) {
      return { ok: false, status: 400, message: `${key} ${rangeText(key)}` }
    }
    const source = current[key].source
    if (source === 'file' || source === 'environment') {
      return {
        ok: false,
        status: 409,
        message: `${key} is managed by ${source === 'file' ? 'ROOK_CONFIG_FILE' : LIMIT_ENV[key]}`,
      }
    }
    if (raw === null) {
      reset.push(key)
    } else {
      values[key] = raw
    }
  }
  return { ok: true, values, ...(reset.length ? { reset } : null) }
}
