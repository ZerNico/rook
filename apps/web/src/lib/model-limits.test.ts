import { describe, expect, it } from 'vitest'
import type { Provider } from '@rook/core'
import {
  draftOf,
  effectiveLimits,
  emptyDraft,
  fieldNote,
  limitFields,
  limitsLine,
  limitsSummary,
  parseDraft,
  profileChanged,
  providerLimits,
} from './model-limits'

const provider = (extra: Partial<Provider> = {}): Provider => ({
  id: 'p1',
  name: 'Main',
  baseUrl: 'https://llm.example.com/v1',
  model: 'm',
  hasKey: true,
  ...extra,
})

describe('effective limits', () => {
  it('labels an unknown window as default, never detected', () => {
    const limits = providerLimits(provider())
    expect(limits.source).toBe('assumed')
    expect(limits.contextWindowTokens).toBe(32_768)
    expect(limitsSummary(limits)).toBe('32,768-token window · default')
  })

  it('shows every applicable value with its source before anything is typed', () => {
    const limits = providerLimits(provider())
    expect(limits.sources).toEqual({
      contextWindowTokens: 'default',
      maxOutputTokens: 'default',
      maxInputTokens: 'calculated',
    })
    expect(limitsLine(limits)).toEqual([
      { key: 'contextWindowTokens', label: 'Window', value: '32,768', source: 'default' },
      { key: 'maxOutputTokens', label: 'Output reserve', value: '4,096', source: 'default' },
      { key: 'maxInputTokens', label: 'Input', value: '28,672', source: 'calculated' },
    ])
  })

  it('calculates input from the window and output reserve, following manual values', () => {
    const limits = effectiveLimits({ contextWindowTokens: 128_000, maxOutputTokens: 8192 })
    expect(limits).toMatchObject({
      contextWindowTokens: 128_000,
      maxOutputTokens: 8192,
      maxInputTokens: 119_808,
      sources: {
        contextWindowTokens: 'manual',
        maxOutputTokens: 'manual',
        maxInputTokens: 'calculated',
      },
    })
  })

  it('uses detected values and keeps them separate from the window', () => {
    const limits = effectiveLimits({}, { contextWindowTokens: 65_536, maxOutputTokens: 2048 })
    expect(limits.sources).toEqual({
      contextWindowTokens: 'detected',
      maxOutputTokens: 'detected',
      maxInputTokens: 'calculated',
    })
    expect(limits.maxInputTokens).toBe(63_488)
    // An output cap alone says nothing about the window.
    const capOnly = effectiveLimits({}, { maxOutputTokens: 2048 })
    expect(capOnly.detectedWindow).toBe(false)
    expect(capOnly.sources.contextWindowTokens).toBe('default')
  })

  it('marks values that were reduced to fit what the endpoint reports', () => {
    const limits = effectiveLimits(
      { contextWindowTokens: 200_000, maxOutputTokens: 100_000, maxInputTokens: 150_000 },
      { contextWindowTokens: 64_000 },
    )
    expect(limits.contextWindowTokens).toBe(64_000)
    expect(limits.maxOutputTokens).toBe(59_904)
    expect(limits.maxInputTokens).toBe(4096)
    expect(limits.sources).toEqual({
      contextWindowTokens: 'detected',
      maxOutputTokens: 'calculated',
      maxInputTokens: 'calculated',
    })
    expect(limits.capped).toEqual({
      contextWindowTokens: true,
      maxOutputTokens: true,
      maxInputTokens: true,
    })
  })

  it('prefers a manual window, then a detected one', () => {
    expect(providerLimits(provider({ contextWindowTokens: 128_000 })).source).toBe('manual')
    const detected = providerLimits(provider({ detectedLimits: { contextWindowTokens: 65_536 } }))
    expect(detected.source).toBe('detected')
    expect(limitsSummary(detected)).toBe('65,536-token window · detected')
  })

  it('does not call a detected output cap a detected window', () => {
    const limits = providerLimits(provider({ detectedLimits: { maxOutputTokens: 8192 } }))
    expect(limits.source).toBe('assumed')
  })

  it('caps a manual window at what the endpoint reports', () => {
    const limits = effectiveLimits(
      { contextWindowTokens: 200_000 },
      { contextWindowTokens: 64_000 },
    )
    expect(limits.contextWindowTokens).toBe(64_000)
    expect(limits.source).toBe('detected')
  })

  it('ignores values that are not finite numbers', () => {
    const bad = provider({ contextWindowTokens: Number.NaN, maxOutputTokens: Infinity })
    const limits = providerLimits(bad)
    expect(limits.source).toBe('assumed')
    expect(limits.contextWindowTokens).toBe(32_768)
  })
})

const note = (
  key: 'contextWindowTokens' | 'maxInputTokens' | 'maxOutputTokens',
  manual = {},
  detected?: Parameters<typeof effectiveLimits>[1],
) => fieldNote(key, effectiveLimits(manual, detected), detected)

describe('field notes', () => {
  it('shows the default and says nothing was detected for a blank window', () => {
    expect(note('contextWindowTokens')).toEqual({
      placeholder: '32,768 default',
      hint: 'Default 32,768 · not detected',
    })
  })

  it('names the output reserve and the calculated input room', () => {
    expect(note('maxOutputTokens')).toEqual({
      placeholder: '4,096 default',
      hint: 'Default 4,096 · reserved for the reply',
    })
    expect(note('maxInputTokens', { contextWindowTokens: 100_000 })).toEqual({
      placeholder: '95,904 calculated',
      hint: 'Calculated 95,904 · window minus output reserve',
    })
  })

  it('shows detected values and caps', () => {
    expect(note('contextWindowTokens', {}, { contextWindowTokens: 200_000 })).toEqual({
      placeholder: '200,000 detected',
      hint: 'Detected 200,000',
    })
    expect(
      note(
        'contextWindowTokens',
        { contextWindowTokens: 300_000 },
        { contextWindowTokens: 200_000 },
      ).hint,
    ).toBe('Capped at 200,000 · detected')
    expect(note('maxOutputTokens', {}, { maxOutputTokens: 2048 }).placeholder).toBe(
      '2,048 detected',
    )
  })

  it('has no placeholder for a typed value and says when it was reduced', () => {
    expect(note('contextWindowTokens', { contextWindowTokens: 128_000 })).toEqual({
      hint: 'Manual',
    })
    expect(
      note(
        'maxOutputTokens',
        { contextWindowTokens: 8192, maxOutputTokens: 8000 },
        { contextWindowTokens: 8192 },
      ).hint,
    ).toBe('Reduced to 4,096 · reserved for the reply')
  })
})

describe('limit drafts', () => {
  it('parses blank, comma-separated and plain whole numbers', () => {
    expect(parseDraft(emptyDraft())).toMatchObject({ limits: {}, errors: {} })
    const parsed = parseDraft({
      contextWindowTokens: '128,000',
      maxInputTokens: '',
      maxOutputTokens: ' 8192 ',
    })
    expect(parsed.limits).toEqual({ contextWindowTokens: 128_000, maxOutputTokens: 8192 })
    expect(parsed.form).toBeUndefined()
  })

  it('reports per-field problems and then cross-field problems', () => {
    expect(parseDraft({ ...emptyDraft(), contextWindowTokens: '12k' }).errors).toEqual({
      contextWindowTokens: 'Enter a whole number of tokens.',
    })
    expect(
      parseDraft({ ...emptyDraft(), contextWindowTokens: '100' }).errors.contextWindowTokens,
    ).toMatch(/8,192 to 10,000,000/)
    const cross = parseDraft({
      contextWindowTokens: '16000',
      maxInputTokens: '20000',
      maxOutputTokens: '',
    })
    expect(cross.errors).toEqual({})
    expect(cross.form).toMatch(/cannot exceed the context window/)
    expect(
      parseDraft({ ...emptyDraft(), contextWindowTokens: '8192', maxOutputTokens: '8000' }).form,
    ).toMatch(/Reserve at least 4096/)
  })

  it('round-trips saved manual values into text', () => {
    expect(draftOf({ contextWindowTokens: 64_000 })).toEqual({
      contextWindowTokens: '64000',
      maxInputTokens: '',
      maxOutputTokens: '',
    })
  })
})

describe('profile changes and POST fields', () => {
  const saved = provider({ contextWindowTokens: 64_000, maxOutputTokens: 4096 })

  it('compares the exact trimmed endpoint and model', () => {
    expect(profileChanged(saved, ' https://llm.example.com/v1 ', 'm')).toBe(false)
    expect(profileChanged(saved, 'https://llm.example.com/v1/', 'm')).toBe(true)
    expect(profileChanged(saved, saved.baseUrl, 'm2')).toBe(true)
    expect(profileChanged(undefined, 'x', 'y')).toBe(false)
  })

  it('omits limits for a new provider and sends only what was typed', () => {
    expect(limitFields({}, undefined, false)).toEqual({})
    expect(limitFields({ contextWindowTokens: 100_000 }, undefined, false)).toEqual({
      contextWindowTokens: 100_000,
    })
  })

  it('resets a cleared manual value with null and leaves untouched blanks out', () => {
    expect(
      limitFields(
        { maxOutputTokens: 4096 },
        { contextWindowTokens: 64_000, maxOutputTokens: 4096 },
        false,
      ),
    ).toEqual({
      contextWindowTokens: null,
      maxOutputTokens: 4096,
    })
  })

  it('clears every blank field after an endpoint or model change', () => {
    expect(limitFields({}, {}, true)).toEqual({
      contextWindowTokens: null,
      maxInputTokens: null,
      maxOutputTokens: null,
    })
    expect(limitFields({ contextWindowTokens: 32_768 }, saved, true)).toEqual({
      contextWindowTokens: 32_768,
      maxInputTokens: null,
      maxOutputTokens: null,
    })
  })
})
