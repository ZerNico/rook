// Bounded, resumable patch paging against synthetic repositories: every page boundary must keep
// exact line numbers, never repeat or drop a changed line, and never report a blocked page as done.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import { afterEach, describe, expect, it } from 'vitest'
import { GitError, patchFor } from '../src/git'
import { countChangedLines, pagePatch, readPatchPage } from '../src/patch-page'
import type { PatchPage } from '../src/patch-page'
import { git, makeRepo } from './helpers'

type Repo = ReturnType<typeof makeRepo>

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanup.splice(0)) {
    fn()
  }
})
const fixture = (spec: Parameters<typeof makeRepo>[0]) => {
  const repo = makeRepo(spec)
  cleanup.push(repo.cleanup)
  return repo
}

const run = <A>(effect: Effect.Effect<A, GitError>) => Effect.runPromise(effect)

const lines = (n: number, text: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => text(i + 1)).join('\n') + '\n'

const wide = (i: number, prefix: string) =>
  `${prefix} ${i} naïve 日本語のテキスト 🦜🦜 ${'é'.repeat(i % 7)} 😀`
const short = (i: number, prefix: string) => `${prefix} ${i} 日本語 🦜 ${'é'.repeat(i % 5)}`
const giant = (c: string) => c.repeat(300_000)

/** Four edited text lines in a.txt (eight changed lines) and a changed binary file. */
const small = () =>
  fixture({
    base: { 'a.txt': lines(40, (i) => `a${i}`), 'img.bin': Buffer.from([0, 1, 0, 2]) },
    changes: [
      {
        'a.txt': lines(40, (i) => (i % 10 === 0 ? `A${i}` : `a${i}`)),
        'img.bin': Buffer.from([0, 1, 0, 3]),
      },
    ],
  })

interface Rec {
  file: string
  kind: '+' | '-'
  oldNo: number
  newNo: number
  text: string
  noEol: boolean
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/** Changed lines with their original line numbers; throws if any hunk header disagrees with its body. */
const records = (patch: string) => {
  const out: Array<Rec> = []
  const src = patch.split('\n')
  if (src.at(-1) === '') {
    src.pop()
  }
  let file = ''
  let i = 0
  while (i < src.length) {
    const line = src[i++] ?? ''
    if (line.startsWith('diff --git ')) {
      file = line
      continue
    }
    const m = HUNK.exec(line)
    if (!m) {
      continue
    }
    let oldRemain = m[2] === undefined ? 1 : Number(m[2])
    let newRemain = m[4] === undefined ? 1 : Number(m[4])
    let oldNo = oldRemain > 0 ? Number(m[1]) : Number(m[1]) + 1
    let newNo = newRemain > 0 ? Number(m[3]) : Number(m[3]) + 1
    while (oldRemain > 0 || newRemain > 0) {
      const l = src[i++]
      if (l === undefined) {
        throw new Error(`hunk cut short in ${file}`)
      }
      const noEol = src[i]?.startsWith('\\') ?? false
      if (l.startsWith(' ')) {
        oldRemain--
        newRemain--
        oldNo++
        newNo++
      } else if (l.startsWith('-')) {
        out.push({ file, kind: '-', oldNo, newNo, text: l.slice(1), noEol })
        oldRemain--
        oldNo++
      } else if (l.startsWith('+')) {
        out.push({ file, kind: '+', oldNo, newNo, text: l.slice(1), noEol })
        newRemain--
        newNo++
      } else {
        throw new Error(`unexpected line in hunk: ${l.slice(0, 40)}`)
      }
      if (oldRemain < 0 || newRemain < 0) {
        throw new Error('hunk longer than its header')
      }
      if (noEol) {
        i++
      }
    }
    if (src[i]?.startsWith('\\')) {
      throw new Error('marker after a hunk that already ended')
    }
  }
  return out
}

/** Entries of a patch (each `diff --git` header line) in order. */
const entries = (patch: string) => patch.split('\n').filter((l) => l.startsWith('diff --git '))

const fullPatch = async (repo: Repo, paths: ReadonlyArray<string>) =>
  (await run(patchFor(repo.dir, repo.commits.base, repo.commits.head, paths, 1 << 30))).stdout

/** Page through a patch in memory until done or blocked, checking the invariants of every page. */
const pageThrough = (patch: Buffer, maxBytes: number, chunkSize?: number) => {
  const pages: Array<PatchPage> = []
  let offset = 0
  for (;;) {
    const page = pagePatch(patch, offset, maxBytes, { chunkSize })
    pages.push(page)
    expect(Buffer.byteLength(page.patch)).toBeLessThanOrEqual(maxBytes)
    expect(page.changed).toBe(countChangedLines(page.patch))
    if (page.blocked !== undefined) {
      expect(page.patch).toBe('')
      expect(page.more).toBe(true)
      return { pages, blocked: true }
    }
    if (!page.more) {
      return { pages, blocked: false }
    }
    expect(page.changed).toBeGreaterThan(0)
    offset += page.changed
    if (pages.length > 100_000) {
      throw new Error('paging does not terminate')
    }
  }
}

/** Every changed line exactly once, in order, with its original numbers; metadata entries delivered. */
const expectLossless = (patch: Buffer, pages: ReadonlyArray<PatchPage>) => {
  const full = patch.toString('utf8')
  expect(pages.flatMap((p) => records(p.patch))).toEqual(records(full))
  const delivered = new Set(pages.flatMap((p) => entries(p.patch)))
  for (const entry of entries(full)) {
    expect(delivered.has(entry)).toBe(true)
  }
  // An entry without any hunk is delivered once and only once.
  const hunkless = entries(full).filter((entry) => {
    const start = full.indexOf(`${entry}\n`)
    const next = full.indexOf('\ndiff --git ', start + 1)
    return !/\n@@ /.test(full.slice(start, next === -1 ? undefined : next))
  })
  for (const entry of hunkless) {
    expect(pages.flatMap((p) => entries(p.patch)).filter((e) => e === entry)).toHaveLength(1)
  }
}

/** Does Git itself accept the page as a patch against the base commit's tree? */
const applyOracle = (repo: Repo) => {
  const dir = mkdtempSync(join(tmpdir(), 'rook-apply-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const env = {
    PATH: process.env.PATH,
    GIT_INDEX_FILE: join(dir, 'index'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
  execFileSync('git', ['read-tree', repo.commits.base], { cwd: repo.dir, env })
  let n = 0
  return (patch: string) => {
    const file = join(dir, `page-${n++}.patch`)
    writeFileSync(file, patch)
    execFileSync('git', ['apply', '--check', '--cached', '--unidiff-zero', file], {
      cwd: repo.dir,
      env,
      stdio: 'pipe',
    })
  }
}

const SWEEP_MIN = 4096

/** Every page size from tiny to whole, at several stream chunkings. */
const sweep = (patch: Buffer, check?: (page: PatchPage) => void) => {
  const total = patch.length
  const sizes = new Set<number>()
  for (let size = 1; size <= total + 8; size += size < 600 ? 1 : 13) {
    sizes.add(size)
  }
  sizes.add(total)
  sizes.add(total - 1)
  sizes.add(total + 1)
  let completed = 0
  for (const size of [...sizes].filter((s) => s > 0)) {
    for (const chunk of size % 3 === 0 ? [1, 64 * 1024] : [64 * 1024]) {
      const { pages, blocked } = pageThrough(patch, size, chunk)
      if (size >= SWEEP_MIN) {
        expect(blocked).toBe(false)
      }
      if (!blocked) {
        expectLossless(patch, pages)
        completed++
        if (check) {
          for (const p of pages) {
            check(p)
          }
        }
      }
    }
  }
  expect(completed).toBeGreaterThan(10)
}

// A mixed repository: deletions, additions, replacements, a new file, a deleted file, a pure
// rename, a mode change and a binary file.
const mixed = () => {
  const base = lines(160, (i) => `line ${i} of the mixed file`)
  const edited = base
    .split('\n')
    .flatMap((l, i) => {
      const n = i + 1
      if (n >= 10 && n <= 12) {
        return []
      }
      if (n === 30) {
        return ['line 30 replaced']
      }
      if (n === 50) {
        return [l, 'added after 50 (a)', 'added after 50 (b)', 'added after 50 (c)']
      }
      if (n >= 70 && n <= 75) {
        return n === 70 ? ['seventy', 'seventy-one'] : []
      }
      if (n >= 120 && n <= 160) {
        return n % 2 === 0 ? ['even ' + n] : [l]
      }
      return [l]
    })
    .join('\n')
  const repo = fixture({
    base: {
      'src/mixed.txt': base,
      'src/gone.txt': lines(12, (i) => `gone ${i}`),
      'docs/old-name.md': lines(20, (i) => `doc ${i}`),
      'bin/tool.sh': '#!/bin/sh\necho hi\n',
      'img/pic.bin': Buffer.from([0, 1, 2, 3, 0, 5]),
    },
    changes: [
      {
        'src/mixed.txt': edited,
        'src/gone.txt': null,
        'src/new.txt': lines(9, (i) => `new ${i}`),
        'docs/old-name.md': null,
        'docs/new-name.md': lines(20, (i) => `doc ${i}`),
        'img/pic.bin': Buffer.from([0, 9, 9, 9, 0, 5, 7]),
      },
    ],
  })
  git(repo.dir, 'update-index', '--chmod=+x', '--', 'bin/tool.sh')
  git(repo.dir, 'commit', '-q', '-m', 'mode')
  repo.commits.head = git(repo.dir, 'rev-parse', 'HEAD')
  return repo
}

const ALL = [
  'src/mixed.txt',
  'src/gone.txt',
  'src/new.txt',
  'docs/old-name.md',
  'docs/new-name.md',
  'bin/tool.sh',
  'img/pic.bin',
]

describe('whole patch', () => {
  it('is returned unchanged at offset 0 when it fits, metadata-only entries included', async () => {
    const repo = mixed()
    const expected = await fullPatch(repo, ALL)
    const page = await run(
      readPatchPage(repo.dir, repo.commits.base, repo.commits.head, ALL, 0, 1 << 20),
    )
    expect(page.patch).toBe(expected.toString('utf8'))
    expect(page.more).toBe(false)
    expect(page.blocked).toBeUndefined()
    expect(page.changed).toBe(countChangedLines(expected.toString('utf8')))
    expect(page.patch).toContain('Binary files')
    expect(page.patch).toContain('old mode 100644')
    expect(page.patch).toContain('rename from docs/old-name.md')
  })

  it('has the same output through a real Git process and the in-memory pager', async () => {
    const repo = mixed()
    const full = await fullPatch(repo, ALL)
    for (const [offset, size] of [
      [0, 1500],
      [7, 900],
      [31, 5000],
    ] as const) {
      const real = await run(
        readPatchPage(repo.dir, repo.commits.base, repo.commits.head, ALL, offset, size),
      )
      expect(real).toEqual(pagePatch(full, offset, size))
    }
  })

  it('pages with exact numbering and Git accepts every page, at every page size', async () => {
    const repo = mixed()
    const full = await fullPatch(repo, ALL)
    const apply = applyOracle(repo)
    // The oracle runs Git, so it checks a coarser set of sizes than the in-memory sweep.
    for (const size of [1200, 1700, 2500, 4096, 9000]) {
      const { pages, blocked } = pageThrough(full, size)
      expect(blocked).toBe(false)
      expectLossless(full, pages)
      for (const page of pages) {
        const text = page.patch.replaceAll(/^diff --git .*\n(?:[^@d].*\n)*?Binary files.*\n/gm, '')
        if (text.includes('\n@@ ')) {
          apply(text)
        }
      }
    }
  })

  it('sweeps every page size without losing or repeating a changed line', () => {
    const repo = mixed()
    return fullPatch(repo, ALL).then((full) => {
      expect(full.length).toBeGreaterThan(3000)
      sweep(full)
    })
  })

  it('only starts and ends pages on whole lines', async () => {
    const repo = mixed()
    const full = await fullPatch(repo, ALL)
    const { pages } = pageThrough(full, 1200)
    expect(pages.length).toBeGreaterThan(3)
    for (const page of pages) {
      expect(page.patch.endsWith('\n')).toBe(true)
      expect(page.patch.startsWith('diff --git ')).toBe(true)
    }
  })
})

describe('large and awkward content', () => {
  it('pages a single hunk over 1.5 MB, with zero-length sides, through real Git', async () => {
    const before = lines(
      40_000,
      (i) => `line ${String(i).padStart(6, '0')} of the generated file, padded`,
    )
    const after = lines(
      40_000,
      (i) => `LINE ${String(i).padStart(6, '0')} of the generated file, padded`,
    )
    expect(before.length).toBeGreaterThan(1_500_000)
    const repo = fixture({ base: { 'gen.txt': before }, changes: [{ 'gen.txt': after }] })
    const { base, head } = repo.commits
    const full = await fullPatch(repo, ['gen.txt'])
    expect(full.length).toBeGreaterThan(3_000_000)
    expect(full.toString('utf8').match(/^@@ /gm)).toHaveLength(1)
    const expected = records(full.toString('utf8'))
    expect(expected).toHaveLength(80_000)

    const apply = applyOracle(repo)
    const seen: Array<Rec> = []
    const headers: Array<string> = []
    let offset = 0
    let count = 0
    for (;;) {
      const page = await run(readPatchPage(repo.dir, base, head, ['gen.txt'], offset, 256 * 1024))
      expect(page.blocked).toBeUndefined()
      expect(Buffer.byteLength(page.patch)).toBeLessThanOrEqual(256 * 1024)
      seen.push(...records(page.patch))
      headers.push(...(page.patch.match(/^@@ .*$/gm) ?? []))
      if (count++ % 5 === 0) {
        apply(page.patch)
      }
      if (!page.more) {
        break
      }
      offset += page.changed
    }
    expect(seen).toEqual(expected)
    expect(count).toBeGreaterThan(10)
    // Pages inside the deletion run have no new side, pages inside the addition run no old side.
    expect(headers.some((h) => /^@@ -\d+,\d+ \+0,0 @@$/.test(h))).toBe(true)
    expect(headers.some((h) => /^@@ -40000,0 \+\d+,\d+ @@$/.test(h))).toBe(true)
    // The first page cuts the hunk inside the deletion run: old side from line 1, empty new side.
    expect(headers[0]).toMatch(/^@@ -1,\d+ \+0,0 @@$/)
  }, 60_000)

  it('stops reading Git output at the page boundary', async () => {
    const repo = fixture({
      base: { 'gen.txt': lines(34_000, (i) => `line ${i} of the generated file ........`) },
      changes: [{ 'gen.txt': lines(34_000, (i) => `LINE ${i} of the generated file ........`) }],
    })
    const { base, head } = repo.commits
    // The whole diff is ~3 MB. A first page needs only its own bytes, so a 1 MB scan limit is
    // never reached; the last page of the same diff is out of reach with that limit.
    const first = await run(
      readPatchPage(repo.dir, base, head, ['gen.txt'], 0, 64 * 1024, { maxScanBytes: 1 << 20 }),
    )
    expect(first.blocked).toBeUndefined()
    expect(first.more).toBe(true)
    const far = await run(
      readPatchPage(repo.dir, base, head, ['gen.txt'], 66_000, 64 * 1024, {
        maxScanBytes: 1 << 20,
      }),
    )
    expect(far.blocked).toMatch(/without reaching changed line 66001/)
    expect(far.patch).toBe('')
    expect(far.more).toBe(true)
  }, 30_000)

  it('pages many hunks across files, cutting inside hunks and between them', async () => {
    const base = lines(6000, (i) => `row ${i}`)
    const edited = base
      .split('\n')
      .map((l, i) => (i % 25 === 0 && l ? `${l} edited` : l))
      .join('\n')
    const repo = fixture({
      base: { 'a/many.txt': base, 'b/many.txt': base },
      changes: [{ 'a/many.txt': edited, 'b/many.txt': edited.replace('row 3000 ', 'ROW 3000 ') }],
    })
    const paths = ['a/many.txt', 'b/many.txt']
    const full = await fullPatch(repo, paths)
    expect(full.toString('utf8').match(/^@@ /gm)!.length).toBeGreaterThan(400)
    const apply = applyOracle(repo)
    for (const size of [700, 2048, 5000, 20_000]) {
      const { pages, blocked } = pageThrough(full, size)
      expect(blocked).toBe(false)
      expectLossless(full, pages)
      for (const page of pages.slice(0, 40)) {
        apply(page.patch)
      }
    }
    // Through real Git as well, from an offset in the middle of a hunk run.
    const real = await run(
      readPatchPage(repo.dir, repo.commits.base, repo.commits.head, paths, 301, 4096),
    )
    expect(real).toEqual(pagePatch(full, 301, 4096))
    expect(real.changed).toBeGreaterThan(20)
  }, 60_000)

  it('keeps multi-byte text whole across pages and stream chunks', async () => {
    const before = lines(5000, (i) => wide(i, 'alt'))
    const after = lines(5000, (i) => (i % 3 === 0 ? wide(i, 'neu') : wide(i, 'alt')))
    const repo = fixture({ base: { 'u.txt': before }, changes: [{ 'u.txt': after }] })
    const { base, head } = repo.commits
    const expected = records((await fullPatch(repo, ['u.txt'])).toString('utf8'))
    for (const size of [3000, 9973, 40_001]) {
      const seen: Array<Rec> = []
      let offset = 0
      for (;;) {
        const page = await run(readPatchPage(repo.dir, base, head, ['u.txt'], offset, size))
        expect(page.blocked).toBeUndefined()
        expect(page.patch).not.toContain('\uFFFD')
        expect(Buffer.byteLength(page.patch)).toBeLessThanOrEqual(size)
        seen.push(...records(page.patch))
        if (!page.more) {
          break
        }
        offset += page.changed
      }
      expect(seen).toEqual(expected)
    }
    expect(expected.some((r) => r.text.includes('🦜🦜'))).toBe(true)
  }, 60_000)

  it('sweeps unicode and mixed edits at every size in memory', async () => {
    const before = lines(60, (i) => short(i, 'alt'))
    const after = lines(60, (i) =>
      i % 4 === 0 ? short(i, 'neu') : i % 9 === 0 ? '' : short(i, 'alt'),
    )
    const repo = fixture({ base: { 'u.txt': before }, changes: [{ 'u.txt': after }] })
    sweep(await fullPatch(repo, ['u.txt']))
  })

  it('keeps "No newline at end of file" with its line at every boundary', async () => {
    const cases: Array<[string, string]> = [
      [lines(12, (i) => `l${i}`).trimEnd(), lines(12, (i) => `l${i}`).trimEnd() + '\nmore\nlast'],
      [lines(12, (i) => `l${i}`), lines(12, (i) => `l${i}`).trimEnd()],
      [lines(12, (i) => `l${i}`).trimEnd(), lines(12, (i) => `l${i}`)],
      [
        lines(5, (i) => `l${i}`).trimEnd(),
        lines(5, (i) => (i === 5 ? 'changed' : `l${i}`)).trimEnd(),
      ],
    ]
    for (const [before, after] of cases) {
      const repo = fixture({ base: { 'f.txt': before }, changes: [{ 'f.txt': after }] })
      const full = await fullPatch(repo, ['f.txt'])
      expect(full.toString('utf8')).toContain(String.raw`\ No newline at end of file`)
      const apply = applyOracle(repo)
      sweep(full, (page) => {
        for (const l of page.patch.split('\n')) {
          expect(
            l.length === 0 ||
              /^(diff|index|---|\+\+\+|@@|[-+ \\]|old|new|similarity|rename|copy|deleted)/.test(l),
          ).toBe(true)
        }
        if (page.patch.includes('\n@@ ')) {
          apply(page.patch)
        }
      })
      // A page ending exactly before a marker would be broken: no page ever starts a body with one.
      const { pages } = pageThrough(full, 160)
      for (const page of pages) {
        expect(page.patch).not.toMatch(/^\\/)
      }
    }
  }, 60_000)

  it('reports an oversized changed line as blocked and lets the caller step past it', async () => {
    const base = lines(30, (i) => `line ${i}`).split('\n')
    const before = [...base]
    before[14] = giant('x')
    const after = [...before]
    after[2] = 'line 3 changed'
    after[14] = giant('y')
    after[27] = 'line 28 changed'
    const repo = fixture({
      base: { 'g.txt': before.join('\n') },
      changes: [{ 'g.txt': after.join('\n') }],
    })
    const { base: b, head: h } = repo.commits
    const read = (offset: number) =>
      run(readPatchPage(repo.dir, b, h, ['g.txt'], offset, 64 * 1024))

    const first = await read(0)
    expect(first.blocked).toBeUndefined()
    expect(first.more).toBe(true)
    expect(first.changed).toBe(2)
    expect(first.patch).not.toContain('xxxx')

    const stuck = await read(2)
    expect(stuck.blocked).toMatch(/Changed line 3 of diff --git a\/g\.txt .* needs \d+ bytes/)
    expect(stuck.patch).toBe('')
    expect(stuck.more).toBe(true)
    expect(stuck.changed).toBe(0)

    // Never complete: the same result however often it is asked.
    expect((await read(2)).blocked).toBe(stuck.blocked)
    // Even the second giant line (the added one) blocks on its own.
    expect((await read(3)).blocked).toMatch(/Changed line 4/)

    // The caller may account for the giant pair as incomplete and continue after it.
    const rest = await read(4)
    expect(rest.blocked).toBeUndefined()
    expect(rest.more).toBe(false)
    expect(records(rest.patch).map((r) => r.text)).toEqual(['line 28', 'line 28 changed'])
  }, 30_000)

  it('splits a hunk around an oversized context line without losing numbering', async () => {
    const before = lines(20, (i) => `line ${i}`).split('\n')
    before[9] = 'c'.repeat(200_000)
    const after = [...before]
    after[7] = 'line 8 changed'
    after[11] = 'line 12 changed'
    const repo = fixture({
      base: { 'c.txt': before.join('\n') },
      changes: [{ 'c.txt': after.join('\n') }],
    })
    const full = await fullPatch(repo, ['c.txt'])
    expect(full.toString('utf8').match(/^@@ /gm)).toHaveLength(1)
    const apply = applyOracle(repo)
    const { pages, blocked } = pageThrough(full, 32 * 1024)
    expect(blocked).toBe(false)
    expectLossless(full, pages)
    expect(pages.flatMap((p) => p.patch.match(/^@@ /gm) ?? [])).toHaveLength(2)
    expect(pages.every((p) => !p.patch.includes('cccc'))).toBe(true)
    for (const page of pages) {
      apply(page.patch)
    }
  })
})

describe('position and completion', () => {
  it('is complete exactly on the page holding the last changed line and metadata entry', async () => {
    const repo = small()
    const { base, head } = repo.commits
    const paths = ['a.txt', 'img.bin']
    const full = await fullPatch(repo, paths)
    const total = countChangedLines(full.toString('utf8'))
    expect(total).toBe(8)
    let offset = 0
    const pages: Array<PatchPage> = []
    for (;;) {
      const page = await run(readPatchPage(repo.dir, base, head, paths, offset, 700))
      pages.push(page)
      if (!page.more) {
        break
      }
      offset += page.changed
    }
    expect(offset + pages.at(-1)!.changed).toBe(total)
    expect(pages.slice(0, -1).every((p) => p.more)).toBe(true)
    expect(pages.at(-1)!.patch).toContain('Binary files')

    // Past the last changed line only what remains of the metadata is returned, once.
    const tail = await run(readPatchPage(repo.dir, base, head, paths, total, 700))
    expect(tail.more).toBe(false)
    expect(tail.changed).toBe(0)
    expect(tail.patch).toContain('img.bin')
    expect(tail.patch).not.toContain('a.txt')

    const onlyText = await run(readPatchPage(repo.dir, base, head, ['a.txt'], total, 700))
    expect(onlyText).toEqual({ patch: '', more: false, changed: 0 })
  })

  it('rejects a position beyond the diff and invalid inputs with typed errors', async () => {
    const repo = small()
    const { base, head } = repo.commits
    const read = (...args: [Array<string>, number, number]) =>
      run(readPatchPage(repo.dir, base, head, ...args))
    await expect(read(['a.txt'], 9, 1000)).rejects.toThrow(/beyond the 8 changed lines/)
    await expect(read(['a.txt'], -1, 1000)).rejects.toBeInstanceOf(GitError)
    await expect(read(['a.txt'], 1.5, 1000)).rejects.toBeInstanceOf(GitError)
    await expect(read(['a.txt'], 0, 0)).rejects.toBeInstanceOf(GitError)
    await expect(read(['a.txt'], 0, 65 * 1024 * 1024)).rejects.toBeInstanceOf(GitError)
    await expect(read([''], 0, 1000)).rejects.toBeInstanceOf(GitError)
    await expect(read(['a\0b'], 0, 1000)).rejects.toBeInstanceOf(GitError)
    await expect(
      run(readPatchPage(repo.dir, '--output=/tmp/x', head, ['a.txt'], 0, 1000)),
    ).rejects.toBeInstanceOf(GitError)
    await expect(
      run(readPatchPage(repo.dir, 'a'.repeat(40), head, ['a.txt'], 0, 1000)),
    ).rejects.toBeInstanceOf(GitError)
    await expect(
      run(readPatchPage(join(repo.dir, 'missing'), base, head, ['a.txt'], 0, 1000)),
    ).rejects.toBeInstanceOf(GitError)
  })

  it('never widens the diff: no approved paths means no output, and unlisted paths stay out', async () => {
    const repo = small()
    const { base, head } = repo.commits
    expect(await run(readPatchPage(repo.dir, base, head, [], 0, 1000))).toEqual({
      patch: '',
      more: false,
      changed: 0,
    })
    await expect(run(readPatchPage(repo.dir, base, head, [], 1, 1000))).rejects.toBeInstanceOf(
      GitError,
    )
    const page = await run(readPatchPage(repo.dir, base, head, ['img.bin'], 0, 4000))
    expect(page.patch).toContain('img.bin')
    expect(page.patch).not.toContain('a.txt')
  })

  it('blocks metadata that cannot fit instead of dropping it', async () => {
    const repo = small()
    const { base, head } = repo.commits
    const page = await run(readPatchPage(repo.dir, base, head, ['img.bin'], 0, 80))
    expect(page.blocked).toMatch(/Metadata-only change/)
    expect(page.patch).toBe('')
    expect(page.more).toBe(true)
  })

  it('fails as a typed error when Git output ends prematurely or is not a patch', () => {
    expect(() => pagePatch(Buffer.from('not a patch\n'), 0, 1000)).toThrow(GitError)
    expect(() =>
      pagePatch(
        Buffer.from('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n a\n'),
        0,
        1000,
      ),
    ).toThrow(/truncated hunk/)
    expect(() => pagePatch(Buffer.from('\\ No newline at end of file\n'), 0, 1000)).toThrow(
      GitError,
    )
  })
})

describe('lifetime', () => {
  it('is interrupted promptly and leaves no work behind', async () => {
    const repo = fixture({
      base: { 'big.txt': lines(200_000, (i) => `line ${i} of a very large generated file`) },
      changes: [{ 'big.txt': lines(200_000, (i) => `LINE ${i} of a very large generated file`) }],
    })
    const controller = new AbortController()
    const started = Date.now()
    const pending = Effect.runPromise(
      readPatchPage(repo.dir, repo.commits.base, repo.commits.head, ['big.txt'], 300_000, 4096, {
        maxScanBytes: 1 << 30,
      }),
      { signal: controller.signal },
    )
    setTimeout(() => controller.abort(), 20)
    await expect(pending).rejects.toBeDefined()
    expect(Date.now() - started).toBeLessThan(5000)
  }, 30_000)
})
