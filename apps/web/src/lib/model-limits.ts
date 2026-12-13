import {
  defaultMaxOutputTokens,
  modelLimitRanges,
  modelLimitsError,
  resolveModelLimits,
} from '@rook/core'
import type { ModelLimits, Provider } from '@rook/core'
import { formatCount } from './format'

/**
 * Per-provider model limits for the Providers screen. The server owns the real resolution; this
 * mirrors it from the shared core helpers so the form can preview an effective window. A limit
 * is only called "detected" when the endpoint actually reported a context window.
 */
export type LimitKey = keyof ModelLimits
export const LIMIT_KEYS: ReadonlyArray<LimitKey> = [
  'contextWindowTokens',
  'maxInputTokens',
  'maxOutputTokens',
]

export const LIMIT_LABEL: Record<LimitKey, string> = {
  contextWindowTokens: 'Context window',
  maxInputTokens: 'Max input',
  maxOutputTokens: 'Max output',
}

/** The window's source as resolved by core. `assumed` is shown as "default". */
export type LimitSource = 'manual' | 'detected' | 'assumed'
export const SOURCE_LABEL: Record<LimitSource, string> = {
  manual: 'manual',
  detected: 'detected',
  assumed: 'default',
}

/** Where one effective value comes from. Calculated values follow from the window and reserve. */
export type FieldSource = 'manual' | 'detected' | 'default' | 'calculated'
export const FIELD_SOURCE_LABEL: Record<FieldSource, string> = {
  manual: 'manual',
  detected: 'detected',
  default: 'default',
  calculated: 'calculated',
}

const finite = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined

/** Copy only known numeric fields; the wire may carry nulls for unset values. */
export function pickLimits(value: ModelLimits | undefined | null): ModelLimits {
  const out: ModelLimits = {}
  for (const key of LIMIT_KEYS) {
    const v = finite(value?.[key])
    if (v !== undefined) {
      out[key] = v
    }
  }
  return out
}

export const hasLimits = (value: ModelLimits | undefined | null) =>
  LIMIT_KEYS.some((k) => finite(value?.[k]) !== undefined)

export interface EffectiveLimits {
  contextWindowTokens: number
  maxInputTokens: number
  maxOutputTokens: number
  /** The window's source, straight from core. */
  source: LimitSource
  /** Source of each value. Input is calculated unless something caps it explicitly. */
  sources: Record<LimitKey, FieldSource>
  /** A typed or default value that did not fit and was reduced to the number shown. */
  capped: Partial<Record<LimitKey, boolean>>
  /** The endpoint reported a window. Other reported values do not count as a window. */
  detectedWindow: boolean
}

export function effectiveLimits(
  manualLimits: ModelLimits,
  detectedLimits?: ModelLimits | null,
): EffectiveLimits {
  const manual = pickLimits(manualLimits)
  const detected = pickLimits(detectedLimits)
  const r = resolveModelLimits(manual, detected)

  const window: FieldSource = r.source === 'assumed' ? 'default' : r.source
  const output: FieldSource =
    manual.maxOutputTokens === r.maxOutputTokens
      ? 'manual'
      : detected.maxOutputTokens === r.maxOutputTokens
        ? 'detected'
        : manual.maxOutputTokens === undefined && r.maxOutputTokens === defaultMaxOutputTokens
          ? 'default'
          : 'calculated'
  const input: FieldSource =
    manual.maxInputTokens === r.maxInputTokens
      ? 'manual'
      : detected.maxInputTokens === r.maxInputTokens
        ? 'detected'
        : 'calculated'

  return {
    contextWindowTokens: r.contextWindowTokens,
    maxInputTokens: r.maxInputTokens,
    maxOutputTokens: r.maxOutputTokens,
    source: r.source,
    sources: {
      contextWindowTokens: window,
      maxInputTokens: input,
      maxOutputTokens: output,
    },
    capped: {
      contextWindowTokens:
        manual.contextWindowTokens !== undefined &&
        manual.contextWindowTokens > r.contextWindowTokens,
      maxInputTokens:
        manual.maxInputTokens !== undefined && manual.maxInputTokens > r.maxInputTokens,
      maxOutputTokens:
        manual.maxOutputTokens !== undefined && manual.maxOutputTokens > r.maxOutputTokens,
    },
    detectedWindow: detected.contextWindowTokens !== undefined,
  }
}

export function providerLimits(provider: Provider): EffectiveLimits {
  return effectiveLimits(provider, provider.detectedLimits)
}

/** "128,000-token window · detected". Never says detected for a default value. */
export function limitsSummary(limits: EffectiveLimits): string {
  return `${formatCount(limits.contextWindowTokens)}-token window · ${SOURCE_LABEL[limits.source]}`
}

const LIMIT_SHORT: Record<LimitKey, string> = {
  contextWindowTokens: 'Window',
  maxOutputTokens: 'Output reserve',
  maxInputTokens: 'Input',
}

/** Display order for compact lines: window, then the reply reserve, then what is left for input. */
export const LINE_KEYS: ReadonlyArray<LimitKey> = [
  'contextWindowTokens',
  'maxOutputTokens',
  'maxInputTokens',
]

export interface LimitLineItem {
  key: LimitKey
  label: string
  value: string
  source: string
}

/** Compact items for a profile: every applicable value with where it comes from. */
export function limitsLine(limits: EffectiveLimits): Array<LimitLineItem> {
  return LINE_KEYS.map((key) => ({
    key,
    label: LIMIT_SHORT[key],
    value: formatCount(limits[key]),
    source: FIELD_SOURCE_LABEL[limits.sources[key]],
  }))
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

export interface FieldNote {
  /** Faint text inside a blank input. Never part of the draft or the request. */
  placeholder?: string
  /** Short sublabel under the field. */
  hint: string
}

/**
 * What a limit field should show before and after typing. A blank field shows the value Rook will
 * use and its source; a typed one confirms that it is manual and says when it had to be reduced.
 */
export function fieldNote(
  key: LimitKey,
  limits: EffectiveLimits,
  detected?: ModelLimits | null,
): FieldNote {
  const value = formatCount(limits[key])
  const source = limits.sources[key]
  const reported = pickLimits(detected)[key]
  const tail: Record<LimitKey, string> = {
    contextWindowTokens: '',
    maxOutputTokens: 'reserved for the reply',
    maxInputTokens: 'window minus output reserve',
  }
  const reason = tail[key]

  let hint: string
  if (key === 'contextWindowTokens') {
    if (source === 'manual') {
      hint =
        reported === undefined ? 'Manual' : `Manual · endpoint reports ${formatCount(reported)}`
    } else if (source === 'detected') {
      hint = limits.capped[key] ? `Capped at ${value} · detected` : `Detected ${value}`
    } else {
      hint = `Default ${value} · not detected`
    }
  } else if (source === 'manual') {
    hint = `Manual${reason ? ` · ${reason}` : ''}`
  } else if (limits.capped[key]) {
    const why = source === 'detected' ? 'endpoint limit' : reason
    hint = `Reduced to ${value}${why ? ` · ${why}` : ''}`
  } else {
    hint = `${capitalize(FIELD_SOURCE_LABEL[source])} ${value}${reason ? ` · ${reason}` : ''}`
  }

  return source === 'manual'
    ? { hint }
    : { hint, placeholder: `${value} ${FIELD_SOURCE_LABEL[source]}` }
}

// Form drafts keep text so a half-typed number is never rewritten under the user.
export type LimitDraft = Record<LimitKey, string>

export const emptyDraft = (): LimitDraft => ({
  contextWindowTokens: '',
  maxInputTokens: '',
  maxOutputTokens: '',
})

export function draftOf(value?: ModelLimits | null): LimitDraft {
  const draft = emptyDraft()
  for (const key of LIMIT_KEYS) {
    const v = finite(value?.[key])
    if (v !== undefined) {
      draft[key] = String(v)
    }
  }
  return draft
}

export interface ParsedDraft {
  limits: ModelLimits
  errors: Partial<Record<LimitKey, string>>
  /** A cross-field problem, for example an output reserve larger than the window allows. */
  form?: string
}

export function parseDraft(draft: LimitDraft): ParsedDraft {
  const limits: ModelLimits = {}
  const errors: Partial<Record<LimitKey, string>> = {}
  for (const key of LIMIT_KEYS) {
    const text = draft[key].trim()
    if (!text) {
      continue
    }
    if (!/^\d[\d,_ ]*$/.test(text)) {
      errors[key] = 'Enter a whole number of tokens.'
      continue
    }
    const value = Number(text.replaceAll(/[,_ ]/g, ''))
    const [min, max] = modelLimitRanges[key]
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      errors[key] = `Use ${formatCount(min)} to ${formatCount(max)} tokens.`
      continue
    }
    limits[key] = value
  }
  if (Object.keys(errors).length > 0) {
    return { limits, errors }
  }
  return { limits, errors, form: modelLimitsError(limits) }
}

/** True when the exact endpoint or model differs from the saved provider. No normalization. */
export function profileChanged(
  existing: Pick<Provider, 'baseUrl' | 'model'> | undefined,
  baseUrl: string,
  model: string,
): boolean {
  return Boolean(
    existing && (baseUrl.trim() !== existing.baseUrl || model.trim() !== existing.model),
  )
}

export type LimitFields = { [K in LimitKey]?: number | null }

/**
 * Flat POST fields. A number sets a manual value, null resets it, omission leaves it alone.
 * After an endpoint or model change every blank field is reset so nothing stale survives.
 */
export function limitFields(
  limits: ModelLimits,
  existing: ModelLimits | undefined,
  changed: boolean,
): LimitFields {
  const out: LimitFields = {}
  for (const key of LIMIT_KEYS) {
    const value = limits[key]
    if (value !== undefined) {
      out[key] = value
    } else if (existing && (changed || finite(existing[key]) !== undefined)) {
      out[key] = null
    }
  }
  return out
}
