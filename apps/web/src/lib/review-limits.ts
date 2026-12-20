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
    label: 'Maximum review time',
    unit: 'seconds',
    help: 'How long one pass can run.',
    adaptive: true,
  },
  {
    key: 'maxRequests',
    label: 'Model requests',
    unit: 'requests',
    help: 'Requests to the provider in one pass, retries included.',
    adaptive: true,
  },
  {
    key: 'maxToolCalls',
    label: 'Repository tool calls',
    unit: 'calls',
    help: 'Reads and searches in the repository during one pass.',
    adaptive: true,
  },
  {
    key: 'maxFindings',
    label: 'Maximum findings',
    unit: 'findings',
    help: 'The most findings one pass reports.',
    adaptive: false,
  },
  {
    key: 'maxFiles',
    label: 'Maximum files',
    unit: 'files',
    help: 'Changed files beyond this are listed as skipped.',
    adaptive: false,
  },
  {
    key: 'maxTokens',
    label: 'Token budget',
    unit: 'tokens',
    help: 'Input and output tokens across all requests in one pass.',
    adaptive: true,
  },
  {
    key: 'investigators',
    label: 'Investigators per group',
    unit: 'investigators',
    help: 'A second read checks for missed failures. It can cost more but stays within your limits.',
    adaptive: false,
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
  return `${formatNumber(min)} to ${formatNumber(max)}`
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

/**
 * Whether a field uses Rook's built-in value (sized to the review for adaptive limits) or a number
 * saved here. Operator values are neither: they are read-only.
 */
export type LimitChoice = 'builtin' | 'custom'

export function savedChoice(source: LimitSource): LimitChoice {
  return source === 'database' ? 'custom' : 'builtin'
}

/**
 * One edit in progress. `choice` is explicit, so typing a number never changes what the field
 * means. `text` is kept while the choice is built-in, so switching back restores what was typed.
 * `base` is the saved value the person started from.
 */
export interface Draft {
  choice: LimitChoice
  text: string
  base: number
}
export type Drafts = Partial<Record<LimitKey, Draft>>

/** What a save sends: a number fixes the limit, `null` returns it to the built-in value. */
export type LimitPatch = Partial<Record<LimitKey, number | null>>

export interface FieldState {
  key: LimitKey
  saved: number
  source: LimitSource
  locked: boolean
  /** The choice on screen, draft or saved. */
  choice: LimitChoice
  text: string
  /** The edit differs from what is saved. */
  dirty: boolean
  error?: string
  /** Value to send when this field is saved. `null` returns it to the built-in value. */
  next?: number | null
  /** The saved value moved under an edit that is still unsaved. */
  movedTo?: number
}

/**
 * Merge server settings with local drafts. Drafts win over fresh server data so a background
 * refresh never replaces what someone is typing. Locked fields ignore any draft, and a draft that
 * now matches what is saved is simply clean.
 */
export function fieldStates(settings: ReviewSettings, drafts: Drafts): Array<FieldState> {
  return LIMIT_FIELDS.map(({ key }) => {
    const { value: saved, source } = settings[key]
    const locked = isLocked(source)
    const was = savedChoice(source)
    const draft = locked ? undefined : drafts[key]
    const clean = {
      key,
      saved,
      source,
      locked,
      choice: was,
      text: formatNumber(saved),
      dirty: false,
    }
    if (!draft) {
      return clean
    }
    if (draft.choice === 'builtin') {
      return was === 'builtin'
        ? { ...clean, text: draft.text }
        : { ...clean, choice: 'builtin' as const, text: draft.text, dirty: true, next: null }
    }
    const parsed = parseLimit(key, draft.text)
    if ('error' in parsed) {
      return {
        ...clean,
        choice: 'custom' as const,
        text: draft.text,
        dirty: true,
        error: parsed.error,
      }
    }
    const dirty = was === 'builtin' || parsed.value !== saved
    return {
      ...clean,
      choice: 'custom' as const,
      text: draft.text,
      dirty,
      next: dirty ? parsed.value : undefined,
      movedTo: dirty && was === 'custom' && saved !== draft.base ? saved : undefined,
    }
  })
}

/** Only fields that changed. An empty object means there is nothing to save. */
export function changedFields(states: ReadonlyArray<FieldState>): LimitPatch {
  const patch: LimitPatch = {}
  for (const s of states) {
    if (s.next !== undefined && !s.error) {
      patch[s.key] = s.next
    }
  }
  return patch
}
