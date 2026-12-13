import { describe, expect, it } from 'vitest'
import { hasCompleteCoverage, modelLimitsError, resolveModelLimits } from './model-limits'

describe('per-route model limits', () => {
  it('distinguishes assumptions from configured and detected ceilings', () => {
    expect(resolveModelLimits({})).toEqual({
      contextWindowTokens: 32_768,
      maxInputTokens: 28_672,
      maxOutputTokens: 4096,
      source: 'assumed',
    })
    expect(
      resolveModelLimits({ contextWindowTokens: 65_536 }, { contextWindowTokens: 128_000 }),
    ).toMatchObject({ source: 'manual', contextWindowTokens: 65_536, maxInputTokens: 61_440 })
    expect(
      resolveModelLimits(
        { contextWindowTokens: 128_000, maxOutputTokens: 8192 },
        { contextWindowTokens: 32_768, maxInputTokens: 19_000, maxOutputTokens: 2048 },
      ),
    ).toEqual({
      source: 'detected',
      contextWindowTokens: 32_768,
      maxInputTokens: 19_000,
      maxOutputTokens: 2048,
    })
  })
  it.each([
    [8192, 1024],
    [16_384, 2048],
    [32_768, 4096],
    [128_000, 4096],
    [1_000_000, 4096],
  ])('adapts the default reserve for a %i token window', (window, output) => {
    expect(resolveModelLimits({}, { contextWindowTokens: window })).toMatchObject({
      maxOutputTokens: output,
      maxInputTokens: window - output,
    })
    expect(
      resolveModelLimits({ contextWindowTokens: window, maxOutputTokens: 3000 }).maxOutputTokens,
    ).toBe(3000)
    expect(
      resolveModelLimits({ contextWindowTokens: window }, { maxOutputTokens: 512 }).maxOutputTokens,
    ).toBe(512)
  })
  it('leaves room for output even with a large input limit', () => {
    expect(
      resolveModelLimits({
        contextWindowTokens: 16_384,
        maxInputTokens: 16_384,
        maxOutputTokens: 2048,
      }).maxInputTokens,
    ).toBe(14_336)
    expect(modelLimitsError({ contextWindowTokens: 16_384, maxOutputTokens: 16_000 })).toBeDefined()
    expect(modelLimitsError({ contextWindowTokens: 8192, maxInputTokens: 16_000 })).toBeDefined()
    for (const maxOutputTokens of [-1, 0, Number.NaN, Infinity, 819.2]) {
      expect(modelLimitsError({ maxOutputTokens })).toBeDefined()
    }
  })
})

it('prevents incomplete or contradictory accounting from becoming a clean review', () => {
  const coverage = {
    groupsPlanned: 2,
    groupsCompleted: 2,
    filesPlanned: 1,
    filesCompleted: 1,
    changedLines: 50,
    reviewedLines: 50,
    contextWindowTokens: 8192,
    contextRetries: 1,
  }
  expect(hasCompleteCoverage({ complete: true })).toBe(true)
  expect(hasCompleteCoverage({ complete: true, coverage })).toBe(true)
  expect(hasCompleteCoverage({ complete: false, coverage })).toBe(false)
  for (const partial of [
    { reviewedLines: 49 },
    { filesCompleted: 0 },
    { groupsCompleted: 1 },
    { reviewedLines: 51 },
    { changedLines: -1, reviewedLines: -1 },
  ]) {
    expect(hasCompleteCoverage({ complete: true, coverage: { ...coverage, ...partial } })).toBe(
      false,
    )
  }
})
