import { describe, expect, it } from 'vitest'
import { parseDiff } from './diff'
import type { DiffFile } from './diff'
import {
  COLLAPSE_OVER,
  METRICS,
  MATCH_LIMIT,
  VIRTUAL_FILE_COUNT,
  VIRTUAL_ROW_COUNT,
  anchorKey,
  buildFileSearch,
  buildLayout,
  diffMetrics,
  displayWidth,
  estimateItemSize,
  fileKey,
  hunkTokens,
  indexByPath,
  initiallyCollapsed,
  isLargeDiff,
  itemKey,
  lineItemIndex,
  matchFiles,
  nextAnchor,
  resolveFileIndex,
} from './diff-layout'

/** A synthetic added file of `rows` lines, split into hunks of at most `hunk` lines. */
function synthetic(path: string, rows: number, hunk = rows): Array<DiffFile> {
  const parts = [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${path}`,
  ]
  for (let start = 0; start < rows; start += hunk) {
    const n = Math.min(hunk, rows - start)
    parts.push(`@@ -0,0 +${start + 1},${n} @@`)
    for (let i = 0; i < n; i += 1) {
      parts.push(`+const v${start + i} = ${start + i}`)
    }
  }
  return parseDiff(`${parts.join('\n')}\n`)
}

const many = (count: number, rows = 1) =>
  Array.from({ length: count }, (_, i) => synthetic(`src/m${i}/file${i}.ts`, rows)).flat()

const none = new Set<number>()
const noFindings = new Map<string, Array<unknown>>()

describe('isLargeDiff', () => {
  it('renders ordinary diffs in full', () => {
    expect(isLargeDiff(many(VIRTUAL_FILE_COUNT, 10))).toBe(false)
    expect(isLargeDiff(synthetic('a.ts', VIRTUAL_ROW_COUNT))).toBe(false)
  })

  it('virtualizes on the file count or the total row count', () => {
    expect(isLargeDiff(many(VIRTUAL_FILE_COUNT + 1))).toBe(true)
    expect(isLargeDiff(synthetic('a.ts', VIRTUAL_ROW_COUNT + 1))).toBe(true)
    expect(isLargeDiff([...synthetic('a.ts', 1000), ...synthetic('b.ts', 501)])).toBe(true)
  })
})

describe('initiallyCollapsed', () => {
  it('folds only long files, and only when everything is rendered', () => {
    const files = [...synthetic('short.ts', 3), ...synthetic('long.ts', COLLAPSE_OVER + 1)]
    expect([...initiallyCollapsed(files, false)]).toEqual([1])
    expect(initiallyCollapsed(files, true).size).toBe(0)
  })
})

describe('buildLayout', () => {
  const files = parseDiff(`diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,2 +1,2 @@
 keep
-gone
+fresh
diff --git a/img.png b/img.png
Binary files a/img.png and b/img.png differ
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1 +1,2 @@
 x
+y
@@ -9 +10 @@ ctx
-old
+new
`)

  it('lays every file out as one flat sequence', () => {
    const layout = buildLayout(files, none, noFindings)
    expect(layout.items.map((i) => i.kind)).toEqual([
      'file',
      'hunk',
      'line',
      'line',
      'line',
      'file',
      'note',
      'file',
      'hunk',
      'line',
      'line',
      'hunk',
      'line',
      'line',
    ])
    expect(layout.fileStart).toEqual([0, 5, 7])
  })

  it('puts each finding on an added line right below it', () => {
    const anchored = new Map([[anchorKey('a.ts', 2), ['one', 'two']]])
    const kinds = buildLayout(files, none, anchored).items.slice(0, 7)
    expect(kinds.map((i) => i.kind)).toEqual([
      'file',
      'hunk',
      'line',
      'line',
      'line',
      'finding',
      'finding',
    ])
  })

  it('keeps only the header of a collapsed file and keys stay stable', () => {
    const open = buildLayout(files, none, noFindings)
    const folded = buildLayout(files, new Set([0]), noFindings)
    expect(folded.items.filter((i) => i.file === 0)).toHaveLength(1)
    expect(folded.fileStart).toEqual([0, 1, 3])
    expect(itemKey(folded.items[3])).toBe(itemKey(open.items[7]))
    expect(new Set(open.items.map(itemKey)).size).toBe(open.items.length)
  })

  it('finds the item of a new-side line, never a removed one', () => {
    const layout = buildLayout(files, none, noFindings)
    expect(lineItemIndex(files, layout, 2, 10)).toBe(13)
    expect(lineItemIndex(files, layout, 0, 2)).toBe(4)
    expect(lineItemIndex(files, layout, 0, 99)).toBe(-1)
    expect(lineItemIndex(files, buildLayout(files, new Set([0]), noFindings), 0, 2)).toBe(-1)
  })

  it('scales to a pull request with hundreds of files and tens of thousands of rows', () => {
    const big = [...many(320, 90), ...synthetic('giant.ts', 2000, 500)]
    const t = performance.now()
    const layout = buildLayout(big, none, noFindings)
    expect(performance.now() - t).toBeLessThan(500)
    expect(layout.items.length).toBe(320 * 92 + 1 + 4 + 2000)
    expect(lineItemIndex(big, layout, 320, 1999)).toBeGreaterThan(0)
  })
})

describe('file identity', () => {
  it('keys files uniquely even when a path repeats', () => {
    const files = [...synthetic('a.ts', 1), ...synthetic('a.ts', 1)]
    expect(new Set(files.map(fileKey)).size).toBe(2)
  })

  it('resolves a path to the file showing the line, else the first file with it', () => {
    const files = [...synthetic('a.ts', 2), ...synthetic('b.ts', 1), ...synthetic('a.ts', 5)]
    const byPath = indexByPath(files)
    expect(resolveFileIndex(files, byPath, 'a.ts')).toBe(0)
    expect(resolveFileIndex(files, byPath, 'a.ts', 4)).toBe(2)
    expect(resolveFileIndex(files, byPath, 'a.ts', 99)).toBe(0)
    expect(resolveFileIndex(files, byPath, 'gone.ts')).toBe(-1)
  })
})

describe('metrics and estimates', () => {
  it('counts tabs at full width and sizes gutters from the largest line number', () => {
    expect(displayWidth('\tx')).toBe(5)
    const files = parseDiff(
      'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -12000,1 +12000,1 @@\n-x\n+\tlong line\n',
    )
    expect(diffMetrics(files)).toEqual({ maxColumns: 13, digits: 5 })
    expect(diffMetrics([]).digits).toBe(3)
  })

  it('estimates wrapped lines from the columns that fit', () => {
    const files = parseDiff(
      `diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+${'y'.repeat(250)}\n`,
    )
    const line = { kind: 'line', file: 0, hunk: 0, line: 1 } as const
    expect(estimateItemSize(files, line, undefined)).toBe(METRICS.line)
    expect(estimateItemSize(files, line, 100)).toBe(METRICS.line + 2 * METRICS.lineBox)
    expect(estimateItemSize(files, { kind: 'file', file: 0 }, undefined)).toBe(METRICS.header)
    expect(estimateItemSize(files, { kind: 'file', file: 1 }, undefined)).toBe(
      METRICS.header + METRICS.fileGap,
    )
  })
})

describe('hunkTokens', () => {
  it('tokenizes a hunk once, keeping old and new sides apart', () => {
    const files = parseDiff(
      'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-/* open\n+const x = 1\n keep */\n',
    )
    const tokens = hunkTokens(files[0], 0)!
    expect(tokens.map((t) => t.map((p) => p.text).join(''))).toEqual([
      '/* open',
      'const x = 1',
      'keep */',
    ])
    expect(tokens[1][0]).toEqual({ kind: 'keyword', text: 'const' })
    // The deleted comment opener does not colour the new side.
    expect(tokens[2].some((t) => t.kind === 'comment')).toBe(false)
    expect(hunkTokens(files[0], 0)).toBe(tokens)
  })

  it('leaves unknown languages as plain text', () => {
    const files = parseDiff(
      'diff --git a/x.weird b/x.weird\n--- a/x.weird\n+++ b/x.weird\n@@ -1 +1 @@\n-a\n+b\n',
    )
    expect(hunkTokens(files[0], 0)).toBeUndefined()
  })
})

describe('file search', () => {
  const files = [
    ...synthetic('src/ui/button.tsx', 1),
    ...synthetic('src/button/index.ts', 1),
    ...synthetic('docs/readme.md', 1),
  ]
  const search = buildFileSearch(files)

  it('ranks name matches before path matches', () => {
    expect(matchFiles(search, 'button').indexes).toEqual([0, 1])
    expect(matchFiles(search, 'index button').indexes).toEqual([1])
  })

  it('lists every file for an empty query and caps what it returns', () => {
    expect(matchFiles(search, '').total).toBe(3)
    const lots = buildFileSearch(many(MATCH_LIMIT + 10))
    const res = matchFiles(lots, 'file')
    expect(res.indexes).toHaveLength(MATCH_LIMIT)
    expect(res.total).toBe(MATCH_LIMIT + 10)
  })
})

describe('nextAnchor', () => {
  const at = [2, 2, 7, 12]
  it('steps from the current finding and wraps around', () => {
    expect(nextAnchor(at, 1, 0, 1)).toBe(2)
    expect(nextAnchor(at, 3, 0, 1)).toBe(0)
    expect(nextAnchor(at, 0, 0, -1)).toBe(3)
  })

  it('continues from the file in view when there is no current finding', () => {
    expect(nextAnchor(at, -1, 0, 1)).toBe(0)
    expect(nextAnchor(at, -1, 7, 1)).toBe(2)
    expect(nextAnchor(at, -1, 8, 1)).toBe(3)
    expect(nextAnchor(at, -1, 13, 1)).toBe(0)
    expect(nextAnchor(at, -1, 7, -1)).toBe(1)
    expect(nextAnchor(at, -1, 0, -1)).toBe(3)
    expect(nextAnchor([], -1, 0, 1)).toBe(-1)
  })
})
