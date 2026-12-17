import { expect, it } from 'vitest'
import { checkReplacement } from '../src/suggestion'

it('accepts plain edits with tabs and Unicode', () => {
  expect(checkReplacement({ before: ['\tconst a = "ü"'], after: ['\tconst a = "ü😀"'] })).toEqual({
    before: ['\tconst a = "ü"'],
    after: ['\tconst a = "ü😀"'],
  })
})

it.each([
  ['a line break inside a line', { before: ['a'], after: ['b\nc'] }],
  ['a carriage return', { before: ['a\r'], after: ['b'] }],
  ['a NUL byte', { before: ['a'], after: ['b\u0000'] }],
  ['a bidi override', { before: ['a'], after: ['b‮'] }],
  ['a zero width space', { before: ['a'], after: ['b​'] }],
  ['a lone surrogate', { before: ['a'], after: ['b\ud800'] }],
  ['a fence', { before: ['a'], after: ['```'] }],
  ['an HTML comment', { before: ['a'], after: ['<!-- x -->'] }],
  ['a patch header', { before: ['a'], after: ['@@ -1 +1 @@'] }],
  ['a token', { before: ['a'], after: [`const t = "ghp_${'x'.repeat(30)}"`] }],
  ['no change', { before: ['a'], after: ['a'] }],
  ['only blank lines', { before: ['a'], after: ['  '] }],
  ['a pure insertion', { before: [], after: ['b'] }],
  ['a pure deletion', { before: ['a'], after: [] }],
  [
    'too many replaced lines',
    { before: Array.from({ length: 11 }, (_, i) => `l${i}`), after: ['b'] },
  ],
  ['too much text', { before: ['a'], after: ['x'.repeat(1600)] }],
  ['not lines', { before: 'a', after: ['b'] }],
])('refuses %s', (_name, value) => {
  expect(checkReplacement(value)).toBeUndefined()
})
