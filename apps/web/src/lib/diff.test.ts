import { describe, expect, it } from 'vitest'
import { anchorState, lineText, parseDiff } from './diff'
import { SCENARIOS } from '../test/reviews'

const SAMPLE = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,5 @@
 one
-two
+TWO
+two-b
 three
 four
diff --git a/old.txt b/new.txt
similarity index 90%
rename from old.txt
rename to new.txt
--- a/old.txt
+++ b/new.txt
@@ -5 +5 @@
-x
+y
diff --git a/img.png b/img.png
index 1..2 100644
Binary files a/img.png and b/img.png differ
diff --git a/dead.ts b/dead.ts
deleted file mode 100644
--- a/dead.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-a
-b
`

describe('parseDiff', () => {
  const files = parseDiff(SAMPLE)

  it('parses files, statuses and counts', () => {
    expect(files.map((f) => [f.path, f.status, f.additions, f.deletions])).toEqual([
      ['src/a.ts', 'modified', 2, 1],
      ['new.txt', 'renamed', 1, 1],
      ['img.png', 'binary', 0, 0],
      ['dead.ts', 'deleted', 0, 2],
    ])
    expect(files[1]?.oldPath).toBe('old.txt')
  })

  it('tracks old and new line numbers through a hunk', () => {
    const lines = files[0].hunks[0].lines
    expect(lines.map((l) => [l.kind, l.oldNo, l.newNo])).toEqual([
      ['ctx', 1, 1],
      ['del', 2, undefined],
      ['add', undefined, 2],
      ['add', undefined, 3],
      ['ctx', 3, 4],
      ['ctx', 4, 5],
    ])
  })

  it('returns an empty list for missing or empty input', () => {
    expect(parseDiff(undefined)).toEqual([])
    expect(parseDiff('')).toEqual([])
  })
})

describe('anchorState', () => {
  const files = parseDiff(SAMPLE)
  it('accepts only added lines as inline anchors', () => {
    expect(anchorState(files, 'src/a.ts', 2)).toBe('added')
    expect(anchorState(files, 'src/a.ts', 1)).toBe('context')
    expect(anchorState(files, 'src/a.ts', 99)).toBe('missing')
    expect(anchorState(files, 'nope.ts', 1)).toBe('missing')
  })
  it('reads the text of an anchored line', () => {
    expect(lineText(files, 'src/a.ts', 3)).toBe('two-b')
  })
})

describe('review fixtures', () => {
  it('anchor the regression finding to an added line that exists in the diff', () => {
    const files = parseDiff(SCENARIOS.regression.diff)
    for (const f of SCENARIOS.regression.outcome.result?.findings ?? []) {
      expect(anchorState(files, f.path, f.line)).toBe('added')
    }
    expect(lineText(files, 'src/accounts/store.ts', 24)).toBe('    return null')
  })
})
