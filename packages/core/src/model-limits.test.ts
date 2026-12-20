import { describe, expect, it } from 'vitest'
import {
  hasCompleteCoverage,
  modelLimitsError,
  replyCeilingFor,
  resolveModelLimits,
} from './model-limits'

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
  it.each([
    // window, reported output maximum, reserve
    [32_768, 64_000, 4096],
    [65_536, 64_000, 8192],
    [128_000, 64_000, 16_000],
    [200_000, 64_000, 16_384],
    [200_000, 8192, 8192],
    [200_000, 2048, 2048],
  ])(
    'reserves more of a %i token window when the provider reports a %i token maximum',
    (window, reported, output) => {
      const detected = { contextWindowTokens: window, maxOutputTokens: reported }
      expect(resolveModelLimits({}, detected)).toMatchObject({
        maxOutputTokens: output,
        maxInputTokens: window - output,
      })
      // The operator's own limit still wins, and the reported maximum still caps it.
      expect(resolveModelLimits({ maxOutputTokens: 3000 }, detected).maxOutputTokens).toBe(
        Math.min(3000, reported),
      )
    },
  )
  it('lets a reply grow only as far as anyone allowed', () => {
    // Nobody stated a maximum: the reserve may reach a quarter of the window and one request
    // the reply maximum, both only as a try.
    expect(replyCeilingFor({})).toEqual({ reserve: 8192, request: 16_384, probe: true })
    expect(replyCeilingFor({ contextWindowTokens: 200_000 })).toEqual({
      reserve: 16_384,
      request: 65_536,
      probe: true,
    })
    expect(replyCeilingFor({ contextWindowTokens: 8192 })).toEqual({
      reserve: 2048,
      request: 4096,
      probe: true,
    })
    // The provider stated one: up to it, without a try.
    expect(replyCeilingFor({}, { maxOutputTokens: 64_000 })).toEqual({
      reserve: 8192,
      request: 16_384,
      probe: false,
    })
    expect(replyCeilingFor({}, { maxOutputTokens: 6000 })).toEqual({
      reserve: 6000,
      request: 6000,
      probe: false,
    })
    expect(replyCeilingFor({}, { maxOutputTokens: 1024 })).toEqual({
      reserve: 1024,
      request: 1024,
      probe: false,
    })
    expect(
      replyCeilingFor({}, { contextWindowTokens: 1_000_000, maxOutputTokens: 128_000 }),
    ).toEqual({ reserve: 16_384, request: 65_536, probe: false })
    expect(
      replyCeilingFor({}, { contextWindowTokens: 128_000, maxOutputTokens: 42_000 }).request,
    ).toBe(42_000)
    // The operator's value is exact.
    expect(replyCeilingFor({ maxOutputTokens: 4096, contextWindowTokens: 200_000 })).toEqual({
      reserve: 4096,
      request: 4096,
      probe: false,
    })
    expect(replyCeilingFor({ maxOutputTokens: 8192 }, { maxOutputTokens: 2048 })).toEqual({
      reserve: 2048,
      request: 2048,
      probe: false,
    })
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
