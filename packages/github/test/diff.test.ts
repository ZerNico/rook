import { describe, expect, it } from 'vitest'
import { parsePatch, parseUnifiedDiff } from '../src/diff'
import { DIFF, PATCH } from './fake'

describe('diff anchors', () => {
  it('indexes added right-side lines only', () => {
    const index = parseUnifiedDiff(DIFF)
    expect([...index.get('src/a.ts')!.keys()]).toEqual([2, 4])
    expect(index.get('src/a.ts')!.get(2)).toBe('  return table.get(k) ?? null')
  })

  it('parses a GitHub patch the same way', () => {
    expect([...parsePatch(PATCH).keys()]).toEqual([2, 4])
  })

  it('uses hunk counts so added "+++" and "@@" content cannot confuse it', () => {
    const diff = [
      'diff --git a/x.txt b/x.txt',
      '--- a/x.txt',
      '+++ b/x.txt',
      '@@ -0,0 +1,3 @@',
      '+++ not a header',
      '+@@ -1 +1 @@ not a hunk',
      '+real',
      'diff --git a/y.txt b/y.txt',
      '--- a/y.txt',
      '+++ b/y.txt',
      '@@ -1 +1 @@',
      '-old',
      '+new',
    ].join('\n')
    const index = parseUnifiedDiff(diff)
    expect([...index.get('x.txt')!.keys()]).toEqual([1, 2, 3])
    expect(index.get('y.txt')!.get(1)).toBe('new')
  })

  it('skips deletions, binaries, no-newline markers and handles renames and quoted paths', () => {
    const diff = [
      'diff --git a/gone.ts b/gone.ts',
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
      'diff --git a/img.png b/img.png',
      'Binary files a/img.png and b/img.png differ',
      'diff --git a/old.ts b/new name.ts',
      'rename from old.ts',
      'rename to new name.ts',
      '--- a/old.ts',
      String.raw`+++ "b/new\303\251 name.ts"`,
      '@@ -1 +1 @@',
      '-a',
      String.raw`\ No newline at end of file`,
      '+b',
      String.raw`\ No newline at end of file`,
    ].join('\n')
    const index = parseUnifiedDiff(diff)
    expect([...index.keys()]).toEqual(['newé name.ts'])
    expect(index.get('newé name.ts')!.get(1)).toBe('b')
  })

  it('stops trusting a malformed hunk', () => {
    const index = parseUnifiedDiff(
      ['--- a/x', '+++ b/x', '@@ -1,2 +1,2 @@', ' ok', 'garbage', '+never'].join('\n'),
    )
    expect(index.get('x')!.size).toBe(0)
  })
})
