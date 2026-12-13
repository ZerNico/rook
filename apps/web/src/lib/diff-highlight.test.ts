import { describe, expect, it } from 'vitest'
import { findingAnchors, highlightFile, parseDiff, splitPath } from './diff'

const SAMPLE = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,5 @@
 /* open
-two
+TWO */ const x = 1
+const y = 2
 three
diff --git a/notes.txt b/notes.txt
--- a/notes.txt
+++ b/notes.txt
@@ -1 +1 @@
-const old = 1
+const fresh = 2
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1 +1,2 @@
 keep
+return null
`

describe('highlightFile', () => {
  const files = parseDiff(SAMPLE)

  it('returns one token list per line, reproducing each line exactly', () => {
    for (const file of files) {
      const tokens = highlightFile(file)
      expect(tokens).toHaveLength(file.hunks.length)
      file.hunks.forEach((h, hi) => {
        expect(tokens[hi]).toHaveLength(h.lines.length)
        h.lines.forEach((l, li) => {
          expect(tokens[hi][li].map((t) => t.text).join('')).toBe(l.text)
        })
      })
    }
  })

  it('tokenizes added and deleted sides as separate streams', () => {
    const tokens = highlightFile(files[0])[0]
    // New side: the comment opened on the context line closes on the added line.
    expect(tokens[0]).toEqual([{ kind: 'comment', text: '/* open' }])
    expect(tokens[2][0]).toEqual({ kind: 'comment', text: 'TWO */' })
    expect(tokens[2].some((t) => t.kind === 'keyword' && t.text === 'const')).toBe(true)
    // Old side: the deleted line is not swallowed by the comment on the new side.
    expect(tokens[1]).toEqual([{ kind: 'plain', text: 'two' }])
  })

  it('leaves unknown file types plain', () => {
    const tokens = highlightFile(files[1])[0]
    expect(tokens.every((line) => line.length === 1 && line[0].kind === 'plain')).toBe(true)
  })
})

const f = (path: string, line: number, title: string) => ({ path, line, title })

describe('findingAnchors', () => {
  const files = parseDiff(SAMPLE)
  it('lists findings on added lines in reading order, not input order', () => {
    const anchors = findingAnchors(files, [
      f('b.ts', 2, 'B'),
      f('src/a.ts', 3, 'A2'),
      f('src/a.ts', 2, 'A1'),
    ])
    expect(anchors.map((a) => a.title)).toEqual(['A1', 'A2', 'B'])
  })

  it('skips context lines, missing lines and unknown files', () => {
    const anchors = findingAnchors(files, [
      f('src/a.ts', 1, 'context'),
      f('src/a.ts', 99, 'missing'),
      f('nope.ts', 1, 'unknown file'),
      f('b.ts', 2, 'ok'),
    ])
    expect(anchors.map((a) => a.title)).toEqual(['ok'])
  })

  it('keeps every finding on a shared line with a distinct key', () => {
    const anchors = findingAnchors(files, [f('b.ts', 2, 'one'), f('b.ts', 2, 'two')])
    expect(anchors.map((a) => a.title)).toEqual(['one', 'two'])
    expect(new Set(anchors.map((a) => a.key)).size).toBe(2)
  })

  it('is empty without findings or files', () => {
    expect(findingAnchors(files, [])).toEqual([])
    expect(findingAnchors([], [f('b.ts', 2, 'x')])).toEqual([])
  })
})

describe('splitPath', () => {
  it('separates folder and file name', () => {
    expect(splitPath('a/b/c.ts')).toEqual({ dir: 'a/b/', name: 'c.ts' })
    expect(splitPath('c.ts')).toEqual({ dir: '', name: 'c.ts' })
  })
})
