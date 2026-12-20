import { describe, expect, it } from 'vitest'
import { limitRanges } from '@rook/core'
import type { ReviewSettings } from '@rook/core'
import {
  LIMIT_FIELDS,
  changedFields,
  envName,
  fieldStates,
  isLocked,
  limitMode,
  parseLimit,
} from './review-limits'
import type { LimitSource } from './review-limits'

const settings = (over: Partial<ReviewSettings> = {}): ReviewSettings => ({
  wallSeconds: { value: 600, source: 'default' },
  maxRequests: { value: 40, source: 'default' },
  maxToolCalls: { value: 80, source: 'database' },
  maxFindings: { value: 10, source: 'default' },
  maxFiles: { value: 200, source: 'default' },
  maxTokens: { value: 400_000, source: 'default' },
  investigators: { value: 1, source: 'default' },
  ...over,
})

describe('envName', () => {
  it('maps every limit to its ROOK_REVIEW_* variable', () => {
    expect(envName('maxFiles')).toBe('ROOK_REVIEW_MAX_FILES')
    expect(envName('wallSeconds')).toBe('ROOK_REVIEW_WALL_SECONDS')
    expect(LIMIT_FIELDS.map((f) => envName(f.key))).toEqual([
      'ROOK_REVIEW_WALL_SECONDS',
      'ROOK_REVIEW_MAX_REQUESTS',
      'ROOK_REVIEW_MAX_TOOL_CALLS',
      'ROOK_REVIEW_MAX_FINDINGS',
      'ROOK_REVIEW_MAX_FILES',
      'ROOK_REVIEW_MAX_TOKENS',
      'ROOK_REVIEW_INVESTIGATORS',
    ])
  })
})

describe('LIMIT_FIELDS', () => {
  it('covers exactly the limits core defines', () => {
    expect(LIMIT_FIELDS.map((f) => f.key).toSorted()).toEqual(Object.keys(limitRanges).toSorted())
  })
})

const field = (key: (typeof LIMIT_FIELDS)[number]['key']) => {
  const found = LIMIT_FIELDS.find((f) => f.key === key)
  if (!found) {
    throw new Error(key)
  }
  return found
}

describe('limitMode', () => {
  it('sizes the budget limits to the review and leaves findings and files fixed by default', () => {
    expect(LIMIT_FIELDS.filter((f) => f.adaptive).map((f) => f.key)).toEqual([
      'wallSeconds',
      'maxRequests',
      'maxToolCalls',
      'maxTokens',
    ])
  })

  it('tells auto-sized, default, fixed and operator-managed limits apart', () => {
    expect(limitMode(field('maxTokens'), 'default')).toBe('auto')
    expect(limitMode(field('maxFiles'), 'default')).toBe('default')
    expect(limitMode(field('maxTokens'), 'database')).toBe('fixed')
    expect(limitMode(field('maxFiles'), 'database')).toBe('fixed')
    expect(limitMode(field('maxTokens'), 'environment')).toBe('operator')
    expect(limitMode(field('maxFiles'), 'file')).toBe('operator')
  })
})

describe('parseLimit', () => {
  it('accepts whole numbers inside the range, with grouping', () => {
    expect(parseLimit('maxFiles', '250')).toEqual({ value: 250 })
    expect(parseLimit('maxTokens', ' 1,500,000 ')).toEqual({ value: 1_500_000 })
    expect(parseLimit('maxFiles', '1')).toEqual({ value: 1 })
    expect(parseLimit('maxFiles', '500')).toEqual({ value: 500 })
  })

  it('rejects empty, fractional, signed, exponent and out-of-range input', () => {
    for (const bad of ['', '  ', '1.5', '-3', '1e3', 'abc', '0x10']) {
      expect('error' in parseLimit('maxFiles', bad)).toBe(true)
    }
    expect(parseLimit('maxFiles', '0')).toEqual({ error: 'Use 1 to 500.' })
    expect(parseLimit('maxFiles', '501')).toEqual({ error: 'Use 1 to 500.' })
    expect(parseLimit('wallSeconds', '9')).toEqual({ error: 'Use 10 to 3,600.' })
    expect('error' in parseLimit('maxTokens', '99999999999999999999')).toBe(true)
  })
})

describe('isLocked', () => {
  it('locks only operator-managed sources', () => {
    const sources: Array<LimitSource> = ['default', 'database', 'file', 'environment']
    expect(sources.map((s) => isLocked(s))).toEqual([false, false, true, true])
  })
})

describe('fieldStates / changedFields', () => {
  it('has no changes without drafts', () => {
    const states = fieldStates(settings(), {})
    expect(states.every((s) => !s.dirty)).toBe(true)
    expect(states.find((s) => s.key === 'maxToolCalls')?.choice).toBe('custom')
    expect(states.find((s) => s.key === 'maxTokens')?.choice).toBe('builtin')
    expect(changedFields(states)).toEqual({})
  })

  it('sends only fields that differ from what is saved', () => {
    const states = fieldStates(settings(), {
      maxFiles: { choice: 'custom', text: '300', base: 200 },
      // Same number and same choice as saved: not a change.
      maxToolCalls: { choice: 'custom', text: '80', base: 80 },
    })
    expect(changedFields(states)).toEqual({ maxFiles: 300 })
  })

  it('treats choosing Custom as a change even when the number matches the automatic one', () => {
    const states = fieldStates(settings(), {
      wallSeconds: { choice: 'custom', text: '600', base: 600 },
    })
    expect(changedFields(states)).toEqual({ wallSeconds: 600 })
  })

  it('sends null to return a custom limit to automatic, and nothing for one already automatic', () => {
    const states = fieldStates(settings(), {
      maxToolCalls: { choice: 'builtin', text: '80', base: 80 },
      maxTokens: { choice: 'builtin', text: '400000', base: 400_000 },
    })
    expect(changedFields(states)).toEqual({ maxToolCalls: null })
    expect(states.find((s) => s.key === 'maxTokens')?.dirty).toBe(false)
  })

  it('ignores typing while a field is on its built-in value', () => {
    const states = fieldStates(settings(), {
      maxTokens: { choice: 'builtin', text: '9', base: 400_000 },
    })
    const s = states.find((x) => x.key === 'maxTokens')
    expect(s?.dirty).toBe(false)
    expect(s?.error).toBeUndefined()
    expect(changedFields(states)).toEqual({})
  })

  it('keeps an invalid draft visible and out of the patch', () => {
    const states = fieldStates(settings(), {
      maxFiles: { choice: 'custom', text: '9999', base: 200 },
    })
    const s = states.find((x) => x.key === 'maxFiles')
    expect(s).toMatchObject({ dirty: true, text: '9999', error: 'Use 1 to 500.' })
    expect(changedFields(states)).toEqual({})
  })

  it('ignores drafts for fields an operator manages', () => {
    const states = fieldStates(settings({ maxFiles: { value: 50, source: 'environment' } }), {
      maxFiles: { choice: 'custom', text: '300', base: 200 },
    })
    const s = states.find((x) => x.key === 'maxFiles')
    expect(s).toMatchObject({ locked: true, text: '50', dirty: false })
    expect(changedFields(states)).toEqual({})
  })

  it('flags a saved value that moved under an unsaved edit, and treats a match as clean', () => {
    const moved = fieldStates(settings({ maxFiles: { value: 250, source: 'database' } }), {
      maxFiles: { choice: 'custom', text: '300', base: 200 },
    }).find((x) => x.key === 'maxFiles')
    expect(moved).toMatchObject({ dirty: true, movedTo: 250, next: 300 })

    const same = fieldStates(settings({ maxFiles: { value: 300, source: 'database' } }), {
      maxFiles: { choice: 'custom', text: '300', base: 200 },
    }).find((x) => x.key === 'maxFiles')
    expect(same).toMatchObject({ dirty: false, movedTo: undefined })
  })
})
