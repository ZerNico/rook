import { limitRanges } from '@rook/core'
import type { ReviewLimits, ReviewSettings } from '@rook/core'

export type LimitKey = keyof ReviewLimits
export type LimitSource = ReviewSettings[LimitKey]['source']

export interface LimitField {
  key: LimitKey
  label: string
  unit: string
  help: string
  /**
   * Rook sizes this limit to the review when nothing is set, so its default is a ceiling. Setting a
   * value replaces that sizing with a fixed limit.
   */
  adaptive: boolean
}

/** Display order and wording. Ranges come from @rook/core so the server and UI cannot drift. */
export const LIMIT_FIELDS: ReadonlyArray<LimitField> = [
  {
    key: 'wallSeconds',
    label: 'Wall time',
    unit: 'seconds',
    help: 'Longest one review may run.',
    adaptive: true,
  },
  {
    key: 'maxRequests',
    label: 'Model requests',
    unit: 'requests',
    help: 'Requests to the provider in one review, retries included.',
    adaptive: true,
  },
  {
    key: 'maxToolCalls',
    label: 'Tool calls',
    unit: 'calls',
    help: 'Read-only repository tool calls in one review.',
    adaptive: true,
  },
  {
    key: 'maxFindings',
    label: 'Findings',
    unit: 'findings',
    help: 'Most findings one review may report.',
    adaptive: false,
  },
  {
    key: 'maxFiles',
    label: 'Changed files',
    unit: 'files',
    help: 'Most changed files in one review. The rest is reported as skipped.',
    adaptive: false,
  },
  {
    key: 'maxTokens',
    label: 'Tokens',
    unit: 'tokens',
    help: 'Input and output across all requests.',
    adaptive: true,
  },
]

export function limitRange(key: LimitKey): readonly [number, number] {
  return limitRanges[key]
}

/** `maxFiles` -> `ROOK_REVIEW_MAX_FILES`. Matches the server's operator configuration names. */
export function envName(key: LimitKey): string {
  return `ROOK_REVIEW_${key.replaceAll(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`
}

/** File and environment values belong to the operator; the UI and API treat them as read-only. */
export function isLocked(source: LimitSource): boolean {
  return source === 'file' || source === 'environment'
}

export function formatNumber(n: number): string {
  return n.toLocaleString('en-US')
}

export function formatRange(key: LimitKey): string {
  const [min, max] = limitRange(key)
  return `${formatNumber(min)}–${formatNumber(max)}`
}

/** Strict whole-number parse of what a person typed. Commas and spaces are tolerated as grouping. */
export function parseLimit(key: LimitKey, text: string): { value: number } | { error: string } {
  const cleaned = text.trim().replaceAll(/[,\s_]/g, '')
  if (!cleaned) {
    return { error: 'Enter a number.' }
  }
  if (!/^\d+$/.test(cleaned)) {
    return { error: 'Use a whole number.' }
  }
  const value = Number(cleaned)
  const [min, max] = limitRange(key)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return { error: `Use ${formatNumber(min)} to ${formatNumber(max)}.` }
  }
  return { value }
}

/**
 * How a limit is governed right now:
 * - `auto`: sized to the review, up to the shown ceiling (adaptive limits left at their default)
 * - `default`: a built-in value that is not sized to the review
 * - `fixed`: a value saved in Rook, replacing the default
 * - `operator`: set by the environment or the instance file, read-only here
 */
export type LimitMode = 'auto' | 'default' | 'fixed' | 'operator'

export function limitMode(field: Pick<LimitField, 'adaptive'>, source: LimitSource): LimitMode {
  if (isLocked(source)) {
    return 'operator'
  }
  if (source === 'database') {
    return 'fixed'
  }
  return field.adaptive ? 'auto' : 'default'
}

/** One edit in progress. `base` is the saved value the person started from. */
export interface Draft {
  text: string
  base: number
}
export type Drafts = Partial<Record<LimitKey, Draft>>

export interface FieldState {
  key: LimitKey
  saved: number
  source: LimitSource
  locked: boolean
  text: string
  /** The edit differs from the saved value. */
  dirty: boolean
  error?: string
  /** Value to send when this field is saved. */
  next?: number
  /** The saved value moved under an edit that is still unsaved. */
  movedTo?: number
}

/**
 * Merge server settings with local drafts. Drafts win over fresh server data so a background
 * refresh never replaces what someone is typing. Locked fields ignore any draft, and a draft that
 * now equals the saved value is simply clean.
 */
export function fieldStates(settings: ReviewSettings, drafts: Drafts): Array<FieldState> {
  return LIMIT_FIELDS.map(({ key }) => {
    const { value: saved, source } = settings[key]
    const locked = isLocked(source)
    const draft = locked ? undefined : drafts[key]
    if (!draft) {
      return { key, saved, source, locked, text: String(saved), dirty: false }
    }
    const parsed = parseLimit(key, draft.text)
    if ('error' in parsed) {
      return { key, saved, source, locked, text: draft.text, dirty: true, error: parsed.error }
    }
    const dirty = parsed.value !== saved
    return {
      key,
      saved,
      source,
      locked,
      text: draft.text,
      dirty,
      next: dirty ? parsed.value : undefined,
      movedTo: dirty && saved !== draft.base ? saved : undefined,
    }
  })
}

/** Only fields that changed. An empty object means there is nothing to save. */
export function changedFields(states: ReadonlyArray<FieldState>): Partial<ReviewLimits> {
  const patch: Partial<ReviewLimits> = {}
  for (const s of states) {
    if (s.next !== undefined && !s.error) {
      patch[s.key] = s.next
    }
  }
  return patch
}
