// Offline regressions for the group planner: every changed line is planned exactly once with its
// original coordinates, every group respects the byte limit unless it is an isolated unsplittable
// piece, and groups can be planned again with smaller limits.
import { describe, expect, it } from 'vitest'
import { CLIPPED, renderFile, renderInventory, toFileDiff } from '../src/diff'
import type { FileDiff } from '../src/diff'
import type { Change } from '../src/git'
import { planGroups, spreadGroups } from '../src/planner'
import type { ReviewGroup } from '../src/planner'

const bytesOf = (text: string) => Buffer.byteLength(text)

const change = (path: string, status: Change['status'] = 'modified', oldPath?: string): Change => ({
  status,
  path,
  ...(oldPath === undefined ? null : { oldPath }),
  oldMode: '100644',
  newMode: '100644',
})

const fileOf = (path: string, patch: string, status: Change['status'] = 'modified') => {
  const parsed = toFileDiff(change(path, status), patch)
  if ('binary' in parsed) {
    throw new Error('unexpected binary')
  }
  return parsed
}

const addPatch = (count: number, text = (i: number) => `line ${i}`, suffix = '') =>
  `@@ -0,0 +1,${count} @@${suffix}\n${Array.from({ length: count }, (_, i) => `+${text(i + 1)}`).join('\n')}\n`

const delPatch = (count: number, text = (i: number) => `gone ${i}`) =>
  `@@ -1,${count} +0,0 @@\n${Array.from({ length: count }, (_, i) => `-${text(i + 1)}`).join('\n')}\n`

/** Change lines in order, keyed by side and original coordinate. */
const keys = (files: ReadonlyArray<FileDiff>) =>
  files.flatMap((f) =>
    f.hunks.flatMap((h) =>
      h.lines
        .filter((l) => l.kind !== 'context')
        .map((l) => (l.kind === 'add' ? `${f.path}:+${l.newLine}` : `${f.path}:-${l.oldLine}`)),
    ),
  )

const HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/** The shared invariants: coverage, order, byte bounds, header counts and contiguous ranges. */
const verify = (
  originals: ReadonlyArray<FileDiff>,
  groups: ReadonlyArray<ReviewGroup>,
  max: number,
) => {
  const planned = groups.flatMap((g) => g.files)
  expect(keys(planned)).toEqual(keys(originals))
  for (const group of groups) {
    expect(group.inventory).toBe(renderInventory(group.files, []))
    expect(group.bytes).toBe(bytesOf(group.inventory))
    expect(group.oversized).toBe(group.bytes > max)
    if (group.oversized) {
      expect(group.files).toHaveLength(1)
    }
    expect(group.changedLines).toBe(keys(group.files).length)
    for (const file of group.files) {
      const adds = new Set<number>()
      for (const hunk of file.hunks) {
        const found = HEADER.exec(hunk.header)
        expect(found).not.toBeNull()
        const oldLines = hunk.lines.filter((l) => l.kind !== 'add')
        const newLines = hunk.lines.filter((l) => l.kind !== 'del')
        expect(Number(found?.[2] ?? 1)).toBe(oldLines.length)
        expect(Number(found?.[4] ?? 1)).toBe(newLines.length)
        if (oldLines.length > 0) {
          expect(Number(found?.[1])).toBe(oldLines[0]?.oldLine)
        }
        if (newLines.length > 0) {
          expect(Number(found?.[3])).toBe(newLines[0]?.newLine)
        }
        for (const [i, line] of hunk.lines.entries()) {
          const prev = hunk.lines[i - 1]
          if (prev?.oldLine !== undefined && line.oldLine !== undefined) {
            expect(line.oldLine).toBe(prev.oldLine + 1)
          }
          if (prev?.newLine !== undefined && line.newLine !== undefined) {
            expect(line.newLine).toBe(prev.newLine + 1)
          }
          if (line.kind === 'add' && line.newLine !== undefined) {
            adds.add(line.newLine)
          }
        }
      }
      expect([...file.added].toSorted((a, b) => a - b)).toEqual([...adds].toSorted((a, b) => a - b))
    }
  }
  for (const original of originals) {
    const union = new Set(
      planned.filter((f) => f.path === original.path).flatMap((f) => [...f.added]),
    )
    expect(union).toEqual(original.added)
  }
}

const total = (files: ReadonlyArray<FileDiff>) => bytesOf(renderInventory(files, []))

const freeze = (files: ReadonlyArray<FileDiff>) => {
  for (const file of files) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        Object.freeze(line)
      }
      Object.freeze(hunk.lines)
      Object.freeze(hunk)
    }
    Object.freeze(file.hunks)
    Object.freeze(file)
  }
  return files
}

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d_2b_79_f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
}

const POOL = [
  '',
  'const x = 1',
  'export function load() {',
  '}',
  '日本語のテキスト 🎉',
  'ünïcödé — “quoted”',
  '    return value',
  'y'.repeat(450),
  '/* comment */',
]

/** A realistic unified patch with several hunks mixing context, deletions and additions. */
const randomPatch = (rand: () => number, hunks: number) => {
  const out: Array<string> = []
  let oldAt = 1 + Math.floor(rand() * 5)
  let newAt = oldAt
  for (let h = 0; h < hunks; h++) {
    oldAt += 1 + Math.floor(rand() * 20)
    newAt = oldAt + (newAt - oldAt)
    const lines: Array<string> = []
    let oc = 0
    let nc = 0
    const size = 1 + Math.floor(rand() * 40)
    for (let i = 0; i < size; i++) {
      const text = POOL[Math.floor(rand() * POOL.length)] ?? ''
      const roll = rand()
      if (roll < 0.35) {
        lines.push(` ${text}`)
        oc++
        nc++
      } else if (roll < 0.7) {
        lines.push(`+${text}`)
        nc++
      } else {
        lines.push(`-${text}`)
        oc++
      }
    }
    const os = oc === 0 ? oldAt - 1 : oldAt
    const ns = nc === 0 ? newAt - 1 : newAt
    out.push(`@@ -${os},${oc} +${ns},${nc} @@ section ${h}`, ...lines)
    oldAt += oc
    newAt += nc
  }
  return `${out.join('\n')}\n`
}

describe('planGroups', () => {
  it('returns nothing for no files and keeps a fitting inventory byte for byte', () => {
    expect(planGroups([], 1000)).toEqual([])
    const files = [
      fileOf('a.ts', addPatch(5)),
      fileOf('b.ts', '@@ -3,2 +3,2 @@ fn\n ctx\n-old\n+new\n'),
    ]
    const groups = planGroups(files, total(files))
    expect(groups).toHaveLength(1)
    expect(groups[0]?.inventory).toBe(renderInventory(files, []))
    expect(groups[0]?.files[0]).toBe(files[0])
    expect(groups[0]?.files[1]).toBe(files[1])
    expect(groups[0]?.changedLines).toBe(7)
    expect(groups[0]?.oversized).toBe(false)
    expect(planGroups(files, Number.POSITIVE_INFINITY)).toHaveLength(1)
    expect(planGroups(files, total(files) - 1).length).toBeGreaterThan(1)
  })

  it('packs 320 small files in order, fits exactly across index width changes and never splits them', () => {
    const files = Array.from({ length: 320 }, (_, i) =>
      fileOf(
        `src/m${i}/file.ts`,
        addPatch(3, (n) => `export const v${i}_${n} = ${n}`),
      ),
    )
    const all = total(files)
    const one = planGroups(files, all)
    expect(one).toHaveLength(1)
    expect(one[0]?.bytes).toBe(all)
    const groups = planGroups(files, all - 1)
    expect(groups.length).toBeGreaterThan(1)
    verify(files, groups, all - 1)

    const small = planGroups(files, 2000)
    verify(files, small, 2000)
    expect(small.length).toBeGreaterThan(5)
    expect(small.every((g) => !g.oversized)).toBe(true)
    const placed = small.flatMap((g) => g.files)
    expect(placed).toHaveLength(320)
    for (const [i, f] of placed.entries()) {
      expect(f).toBe(files[i])
    }
    // Every group is as full as the greedy order allows: the next file would not have fit.
    for (const [i, group] of small.entries()) {
      const next = small[i + 1]?.files[0]
      if (next) {
        const probe = bytesOf(renderInventory([...group.files, next], []))
        expect(probe).toBeGreaterThan(2000)
      }
    }
  })

  it('splits at whole hunks first and leaves their headers and objects untouched', () => {
    const patch = Array.from({ length: 4 }, (_, h) => {
      const at = 100 + h * 100
      return `@@ -${at},3 +${at},4 @@ fn${h}\n ctx a\n-old ${h}\n+new ${h}a\n+new ${h}b\n ctx b\n`
    }).join('')
    const file = fileOf('src/hunks.ts', patch)
    const budget = bytesOf(renderFile({ ...file, hunks: file.hunks.slice(0, 2) }, 1))
    const groups = planGroups([file], budget)
    verify([file], groups, budget)
    expect(groups).toHaveLength(2)
    expect(groups[0]?.files[0]?.hunks[0]).toBe(file.hunks[0])
    expect(groups[0]?.files[0]?.hunks[1]).toBe(file.hunks[1])
    expect(groups[1]?.files[0]?.hunks[0]).toBe(file.hunks[2])
    expect(groups[1]?.files[0]?.hunks[1]).toBe(file.hunks[3])
    expect(groups[0]?.files[0]?.hunks.map((h) => h.header)).toEqual(
      file.hunks.slice(0, 2).map((h) => h.header),
    )
  })

  it('recomputes hunk headers for mixed hunks and keeps absolute coordinates', () => {
    const file = fileOf('src/mixed.ts', '@@ -10,4 +10,5 @@ ctx\n a\n-b\n+B1\n+B2\n c\n d\n')
    const budget = bytesOf(
      renderFile(fileOf('src/mixed.ts', '@@ -10,2 +10,2 @@ ctx\n a\n-b\n+B1\n'), 1),
    )
    const groups = planGroups([file], budget)
    verify([file], groups, budget)
    expect(groups.map((g) => g.files[0]?.hunks.map((h) => h.header))).toEqual([
      ['@@ -10,2 +10,2 @@ ctx'],
      ['@@ -12,2 +12,3 @@ ctx'],
    ])
    expect(groups.map((g) => [...(g.files[0]?.added ?? [])])).toEqual([[11], [12]])
    expect(groups.map((g) => g.changedLines)).toEqual([2, 1])
    expect(groups[1]?.files[0]?.hunks[0]?.lines.map((l) => l.newLine)).toEqual([12, 13, 14])
  })

  it('keeps pure additions and deletion-only hunks well formed when split', () => {
    const added = fileOf(
      'src/new.ts',
      addPatch(6, () => 'x', ' fn'),
    )
    const addBudget = bytesOf(
      renderFile(
        fileOf(
          'src/new.ts',
          addPatch(3, () => 'x', ' fn'),
        ),
        1,
      ),
    )
    const addGroups = planGroups([added], addBudget)
    verify([added], addGroups, addBudget)
    expect(addGroups.map((g) => g.files[0]?.hunks[0]?.header)).toEqual([
      '@@ -0,0 +1,3 @@ fn',
      '@@ -0,0 +4,3 @@ fn',
    ])

    const deleted = fileOf(
      'src/old.ts',
      delPatch(6, () => 'z'),
      'deleted',
    )
    const delBudget = bytesOf(
      renderFile(
        fileOf(
          'src/old.ts',
          delPatch(3, () => 'z'),
          'deleted',
        ),
        1,
      ),
    )
    const delGroups = planGroups([deleted], delBudget)
    verify([deleted], delGroups, delBudget)
    expect(delGroups.map((g) => g.files[0]?.hunks[0]?.header)).toEqual([
      '@@ -1,3 +0,0 @@',
      '@@ -4,3 +0,0 @@',
    ])
    expect(delGroups.every((g) => g.files[0]?.added.size === 0)).toBe(true)
  })

  it('prefers symbol boundaries inside an oversized hunk and falls back to whole-line windows', () => {
    const body = Array.from({ length: 12 }, (_, i) => [
      `export function f${i}() {`,
      `  const a = ${i}`,
      `  const b = ${i} * 2`,
      `  return a + b`,
      `}`,
      '',
    ]).flat()
    const symbols = fileOf(
      'src/symbols.ts',
      addPatch(body.length, (i) => body[i - 1] ?? ''),
    )
    const budget = Math.floor(total([symbols]) / 4)
    const groups = planGroups([symbols], budget)
    verify([symbols], groups, budget)
    expect(groups.length).toBeGreaterThan(3)
    const slices = groups.map((g) => g.files[0]?.hunks[0]?.lines ?? [])
    for (const [i, lines] of slices.entries()) {
      if (i > 0) {
        const first = lines[0]?.text ?? ''
        expect(first === '' || first.startsWith('export function')).toBe(true)
      }
      if (i < slices.length - 1) {
        expect(['}', '']).toContain(lines.at(-1)?.text)
      }
    }

    // Without any boundaries every window is full: one more line would not fit.
    const flat = fileOf(
      'src/flat.ts',
      addPatch(400, (i) => `v${i}`),
    )
    const flatBudget = 1500
    const windows = planGroups([flat], flatBudget)
    verify([flat], windows, flatBudget)
    for (const [i, group] of windows.entries()) {
      const next = windows[i + 1]?.files[0]?.hunks[0]?.lines[0]
      if (next) {
        const nextBytes = bytesOf(`${String(next.newLine).padStart(5)} + ${next.text}`) + 1
        expect(group.bytes + nextBytes).toBeGreaterThan(flatBudget)
      }
    }

    // A boundary in the first half of the window is ignored rather than producing a tiny slice.
    const early = fileOf(
      'src/early.ts',
      addPatch(400, (i) => (i === 2 ? '' : `v${i}`)),
    )
    const earlyGroups = planGroups([early], flatBudget)
    verify([early], earlyGroups, flatBudget)
    expect(earlyGroups[0]?.files[0]?.hunks[0]?.lines.length).toBeGreaterThan(10)
  })

  it('covers a huge new file and a huge deleted file once, in linear time', () => {
    const lines = 60_000
    const created = fileOf(
      'big/new.txt',
      addPatch(lines, (i) => `row ${i} ${'é'.repeat(i % 7)}`),
      'added',
    )
    const removed = fileOf('big/old.txt', delPatch(lines), 'deleted')
    const started = performance.now()
    const groups = planGroups([created, removed], 64 * 1024)
    const elapsed = performance.now() - started
    expect(elapsed).toBeLessThan(10_000)
    verify([created, removed], groups, 64 * 1024)
    expect(groups.reduce((n, g) => n + g.changedLines, 0)).toBe(lines * 2)
    expect(groups.every((g) => !g.oversized)).toBe(true)
  })

  it('counts UTF-8 bytes, not characters', () => {
    const file = fileOf(
      'src/日本語.ts',
      addPatch(80, (i) => `const 変数${i} = '🎉🎉🎉 ünï'`),
    )
    expect(total([file])).toBeGreaterThan(renderInventory([file], []).length)
    for (const max of [300, 700, 1500, 4000]) {
      const groups = planGroups([file], max)
      verify([file], groups, max)
      expect(groups.some((g) => g.bytes > g.inventory.length)).toBe(true)
    }
  })

  it('preserves clipped line indicators and isolates a line that cannot fit', () => {
    const long = 'y'.repeat(16_001)
    const file = fileOf('src/long.ts', `@@ -0,0 +1,3 @@\n+a\n+${long}\n+b\n`)
    expect(file.hunks[0]?.lines[1]?.clipped).toBe(true)
    const budget = bytesOf(renderFile(fileOf('src/long.ts', '@@ -0,0 +1,2 @@\n+a\n+b\n'), 1))
    const groups = planGroups([file], budget)
    verify([file], groups, budget)
    expect(groups.map((g) => [g.changedLines, g.oversized])).toEqual([
      [1, false],
      [1, true],
      [1, false],
    ])
    expect(groups[1]?.inventory).toContain(CLIPPED)
    expect(groups[1]?.files[0]?.hunks[0]?.lines[0]?.clipped).toBe(true)
    expect(groups[1]?.files[0]?.hunks[0]?.header).toBe('@@ -0,0 +2,1 @@')
    expect([...(groups[1]?.files[0]?.added ?? [])]).toEqual([2])
  })

  it('keeps metadata-only files and isolates a file header that cannot fit', () => {
    const renamed = toFileDiff(change('src/b.ts', 'renamed', 'src/a.ts'), '')
    const mode = toFileDiff(change('bin/run.sh'), '')
    if ('binary' in renamed || 'binary' in mode) {
      throw new Error('unexpected binary')
    }
    const files = [renamed, fileOf('src/c.ts', addPatch(2)), mode]
    const groups = planGroups(files, total(files))
    expect(groups).toHaveLength(1)
    expect(groups[0]?.changedLines).toBe(2)
    expect(groups[0]?.inventory).toContain('src/a.ts -> src/b.ts (renamed)')
    expect(groups[0]?.inventory).toContain('(no content changes)')
    const split = planGroups(files, total(files) - 1)
    verify(files, split, total(files) - 1)
    expect(split.flatMap((g) => g.files.map((f) => f.path))).toEqual([
      'src/b.ts',
      'src/c.ts',
      'bin/run.sh',
    ])

    const wide = fileOf(`${'deep/'.repeat(60)}file.ts`, addPatch(500), 'added')
    const small = fileOf('a.ts', addPatch(1))
    const mixed = planGroups([wide, small], 120)
    verify([wide, small], mixed, 120)
    expect(mixed.map((g) => g.oversized)).toEqual([true, false])
    expect(mixed[0]?.files[0]).toBe(wide)
    expect(mixed[0]?.changedLines).toBe(500)
  })

  it('isolates every unsplittable piece under tiny, zero, negative and NaN budgets', () => {
    const files = [
      fileOf('a.ts', addPatch(3)),
      fileOf('b.ts', '@@ -1,2 +1,2 @@\n-x\n+y\n z\n'),
      fileOf('c.ts', delPatch(2), 'deleted'),
    ]
    for (const max of [Number.NaN, -5, 0, 1, 10, 40]) {
      const groups = planGroups(files, max)
      verify(files, groups, Number.isNaN(max) ? 0 : max)
      expect(groups.every((g) => g.oversized)).toBe(true)
    }
    // Budgets just above the headers isolate single lines but still cover everything.
    for (const max of [55, 60, 70, 85, 100]) {
      verify(files, planGroups(files, max), max)
    }
  })

  it('plans groups again with smaller limits without gaps, overlap or lost coordinates', () => {
    const mixed = [
      fileOf('src/a.ts', randomPatch(seeded(1), 6)),
      fileOf(
        'src/big.ts',
        addPatch(5000, (i) => `export const v${i} = '日本語 ${i}'`),
        'added',
      ),
      fileOf('src/b.ts', randomPatch(seeded(2), 4)),
      fileOf('src/gone.ts', delPatch(1500), 'deleted'),
    ]
    const refine = (
      files: ReadonlyArray<FileDiff>,
      budgets: ReadonlyArray<number>,
    ): Array<ReviewGroup> => {
      const [budget, ...rest] = budgets
      if (budget === undefined) {
        return []
      }
      const groups = planGroups(files, budget)
      verify(files, groups, budget)
      return rest.length === 0 ? groups : groups.flatMap((g) => refine(g.files, rest))
    }
    const budgets = [40_000, 9000, 2000, 600, 200]
    const leaves = refine(mixed, budgets)
    verify(mixed, leaves, 200)
    expect(leaves.length).toBeGreaterThan(100)

    // Planning a group again at the same limit is stable.
    for (const group of planGroups(mixed, 5000)) {
      const again = planGroups(group.files, 5000)
      expect(again).toHaveLength(1)
      expect(again[0]?.inventory).toBe(group.inventory)
      expect(again[0]?.oversized).toBe(group.oversized)
    }
  })

  it('holds the invariants for random patches over a sweep of budgets', () => {
    for (let seed = 1; seed <= 12; seed++) {
      const rand = seeded(seed * 97)
      const files = Array.from({ length: 1 + (seed % 5) }, (_, i) =>
        fileOf(`pkg${seed}/f${i}.ts`, randomPatch(rand, 1 + Math.floor(rand() * 6))),
      )
      const all = total(files)
      for (let max = 20; max <= all * 1.5; max = Math.ceil(max * 1.45)) {
        const groups = planGroups(files, max)
        verify(files, groups, max)
        for (const group of groups) {
          verify(
            group.files,
            planGroups(group.files, Math.max(20, Math.floor(max / 3))),
            Math.max(20, Math.floor(max / 3)),
          )
        }
      }
    }
  })

  it('does not mutate its input and is deterministic', () => {
    const files = freeze([
      fileOf('a.ts', randomPatch(seeded(5), 5)),
      fileOf('b.ts', addPatch(300), 'added'),
    ])
    const first = planGroups(files, 700)
    const second = planGroups(files, 700)
    expect(second.map((g) => g.inventory)).toEqual(first.map((g) => g.inventory))
    verify(files, first, 700)
  })
})

describe('coverage under a tight token budget', () => {
  it('visits the largest area first and gives other areas a turn without changing any group', () => {
    const groups = [
      'apps/a/a.ts',
      'apps/a/b.ts',
      'apps/b/a.ts',
      'apps/b/b.ts',
      'packages/c/c.ts',
    ].map((path, i) => planGroups([fileOf(path, addPatch([5, 4, 10, 8, 2][i]))], 4000)[0])
    const ordered = spreadGroups(groups)
    expect(ordered.map((g) => groups.indexOf(g))).toEqual([2, 0, 4, 3, 1])
    expect(keys(ordered.flatMap((g) => g.files)).sort()).toEqual(
      keys(groups.flatMap((g) => g.files)).sort(),
    )
    expect(spreadGroups([])).toEqual([])
  })
})
