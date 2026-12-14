import { describe, expect, it } from 'vitest'
import { completion, coverageOf, selectCandidates, summaryOf, walkthroughOf } from '../src/assemble'
import type { DiffLine, FileDiff } from '../src/diff'
import type { Candidate } from '../src/prompts'

const file = (path: string, lines: Array<DiffLine>): FileDiff => ({
  path,
  status: 'modified',
  hunks: [{ header: '@@ -1 +1 @@', lines }],
  added: new Set(lines.flatMap((l) => (l.kind === 'add' && l.newLine ? [l.newLine] : []))),
  bytes: 0,
})
const add = (n: number, clipped = false): DiffLine => ({
  kind: 'add',
  newLine: n,
  text: 'x',
  ...(clipped ? { clipped: true as const } : null),
})
const del = (n: number): DiffLine => ({ kind: 'del', oldLine: n, text: 'x' })
const ctx = (n: number, clipped = false): DiffLine => ({
  kind: 'context',
  oldLine: n,
  newLine: n,
  text: 'x',
  ...(clipped ? { clipped: true as const } : null),
})
const part = (...files: Array<FileDiff>) => ({
  files,
  changedLines: files.reduce(
    (n, f) => n + f.hunks.flatMap((h) => h.lines).filter((l) => l.kind !== 'context').length,
    0,
  ),
})

const a = file('a.ts', [add(1), add(2), del(1), ctx(3)])
const b = file('b.ts', [add(1), ctx(2, true)])
const c = file('c.ts', [add(1, true), add(2)])

describe('coverageOf', () => {
  it('counts a clean run fully and reports nothing uncovered', () => {
    const r = coverageOf([a, b], [{ part: part(a, b), stopped: undefined }], [])
    expect(r).toEqual({
      groupsCompleted: 1,
      reviewedLines: 4,
      filesCompleted: 2,
      changedLines: 4,
      uncovered: [],
    })
  })

  it('ignores clipped context lines but counts clipped changed lines as missing', () => {
    const r = coverageOf([b, c], [{ part: part(b, c), stopped: undefined }], [])
    expect(r.groupsCompleted).toBe(0)
    expect(r.reviewedLines).toBe(2)
    expect(r.changedLines).toBe(3)
    expect(r.filesCompleted).toBe(1)
    expect(r.uncovered).toEqual([
      {
        path: 'c.ts',
        reason: 'partly reviewed: a changed line was longer than the source line limit',
      },
    ])
  })

  it('reviews nothing of a stopped part and names the stop', () => {
    const r = coverageOf([a], [{ part: part(a), stopped: 'tools' }], [])
    expect(r).toMatchObject({ groupsCompleted: 0, reviewedLines: 0, filesCompleted: 0 })
    expect(r.uncovered).toEqual([
      {
        path: 'a.ts',
        reason: 'partly reviewed: stopped early because the tool call limit was reached',
      },
    ])
  })

  it('keeps the unsplit denominator when a file was split across parts', () => {
    const first = file('a.ts', [add(1), del(1)])
    const second = file('a.ts', [add(2), ctx(3)])
    const r = coverageOf(
      [a],
      [
        { part: part(first), stopped: undefined },
        { part: part(second), stopped: undefined },
      ],
      [],
    )
    expect(r).toMatchObject({ groupsCompleted: 2, reviewedLines: 3, changedLines: 3 })
    const partial = coverageOf(
      [a],
      [{ part: part(first), stopped: undefined }],
      [{ part: part(second), reason: 'context limit' }],
    )
    expect(partial).toMatchObject({ reviewedLines: 2, changedLines: 3, filesCompleted: 0 })
    expect(partial.uncovered).toEqual([{ path: 'a.ts', reason: 'partly reviewed: context limit' }])
  })

  it('lets later stopped or clipped reasons replace earlier ones but not failures', () => {
    const r = coverageOf(
      [a, c],
      [
        { part: part(c), stopped: undefined },
        { part: part(c, a), stopped: 'time' },
      ],
      [
        { part: part(a), reason: 'first failure' },
        { part: part(file('d.ts', [add(1)])), reason: 'second failure' },
      ],
    )
    expect(r.uncovered).toEqual([
      { path: 'c.ts', reason: 'partly reviewed: stopped early because the time limit was reached' },
      { path: 'a.ts', reason: 'partly reviewed: stopped early because the time limit was reached' },
      { path: 'd.ts', reason: 'not reviewed: second failure' },
    ])
  })

  it('reports zero coverage when nothing finished', () => {
    const r = coverageOf([a], [], [{ part: part(a), reason: 'provider error' }])
    expect(r).toEqual({
      groupsCompleted: 0,
      reviewedLines: 0,
      filesCompleted: 0,
      changedLines: 3,
      uncovered: [{ path: 'a.ts', reason: 'not reviewed: provider error' }],
    })
  })
})

const coverage = (groupsPlanned: number, groupsCompleted: number, lines = 4, reviewed = lines) => ({
  groupsPlanned,
  groupsCompleted,
  changedLines: lines,
  reviewedLines: reviewed,
})
const base = { failed: [], multi: false, coverageComplete: true, unverified: 0 }

describe('completion', () => {
  it('is complete only with full coverage and every candidate verified', () => {
    expect(
      completion({ ...base, done: [{ stopped: undefined }], coverage: coverage(1, 1) }),
    ).toEqual({ complete: true, notes: [] })
    expect(
      completion({ ...base, done: [{ stopped: undefined }], coverage: coverage(1, 1, 4, 3) })
        .complete,
    ).toBe(false)
  })

  it('orders notes clipped, stopped, failed, size limits, unverified', () => {
    const r = completion({
      done: [
        { stopped: undefined },
        { stopped: 'tools' },
        { stopped: 'time' },
        { stopped: 'tools' },
      ],
      failed: [{ reason: 'x' }, { reason: 'y' }, { reason: 'x' }],
      coverage: coverage(7, 0),
      multi: true,
      coverageComplete: false,
      unverified: 2,
    })
    expect(r).toEqual({
      complete: false,
      notes: [
        'Some changed lines were too long to review in full.',
        'The review stopped early in 3 of 7 groups because the tool call limit was reached and the time limit was reached.',
        '3 of 7 groups could not be reviewed. X. Y.',
        'Some files were not reviewed because of size limits.',
        '2 possible issues could not be verified, so they are not reported.',
      ],
    })
  })

  it('omits the part count for a single whole-change run', () => {
    const r = completion({ ...base, done: [{ stopped: 'output' }], coverage: coverage(1, 0) })
    expect(r.notes).toEqual([
      'The review stopped early because the model reply hit its length limit.',
    ])
  })
})

describe('summaryOf', () => {
  it('prefers a non-empty synthesis, else joins part summaries, then notes', () => {
    expect(summaryOf(' S ', ['a'], [])).toBe('S')
    expect(summaryOf('  ', [' a ', '', 'b'], ['n1', 'n2'])).toBe(
      'a\n\nb\n\nThis review is incomplete. n1 n2',
    )
    expect(summaryOf(undefined, [''], ['n'])).toBe('This review is incomplete. n')
    expect(summaryOf(undefined, ['x'.repeat(5000)], [])).toHaveLength(4000)
  })
})

describe('walkthroughOf', () => {
  it('keeps the first described entry per reviewed path, up to the limit', () => {
    const r = walkthroughOf(
      [
        { path: './a.ts', description: '  ' },
        { path: 'a.ts', description: ' first ' },
        { path: 'a.ts', description: 'second' },
        { path: 'other.ts', description: 'not reviewed' },
        { path: 'b.ts', description: 'b' },
        { path: 'c.ts', description: 'c' },
      ],
      new Set(['a.ts', 'b.ts', 'c.ts']),
      (p) => p.replace(/^\.\//, ''),
      2,
    )
    expect(r).toEqual([
      { path: 'a.ts', description: 'first' },
      { path: 'b.ts', description: 'b' },
    ])
  })
})

const cand = (over: Partial<Candidate>): Candidate => ({
  path: 'a.ts',
  line: 1,
  title: 'Title',
  severity: 'major',
  trigger: 't',
  consequence: 'c',
  explanation: 'e',
  evidence: ['a.ts:1'],
  suggestion: null,
  ...over,
})

describe('selectCandidates', () => {
  it('rejects in order and dedups only against accepted candidates', () => {
    const screened = [
      { candidate: cand({ title: 'Bad', line: 9 }), invalid: 'anchor is not added' },
      { candidate: cand({ title: 'Leak!', line: 2, severity: 'minor' }), invalid: undefined },
      { candidate: cand({ title: 'leak', line: 3 }), invalid: undefined },
      { candidate: cand({ title: 'Other', line: 2 }), invalid: undefined },
      { candidate: cand({ title: 'Old  issue', line: 4 }), invalid: undefined },
      { candidate: cand({ title: 'Bad', line: 9 }), invalid: undefined },
      { candidate: cand({ title: 'Crash', line: 5, severity: 'critical' }), invalid: undefined },
      { candidate: cand({ title: 'Nit', line: 6, severity: 'minor' }), invalid: undefined },
    ]
    const r = selectCandidates(screened, [{ path: 'a.ts', title: 'old issue' }], false)
    expect(r.accepted.map((c) => c.title)).toEqual(['Crash', 'Bad', 'Leak!', 'Nit'])
    expect(r.rejected).toEqual([
      { title: 'Bad', reason: 'Set aside because anchor is not added' },
      { title: 'leak', reason: 'Duplicate of another possible issue' },
      { title: 'Other', reason: 'Duplicate of another possible issue' },
      { title: 'Old  issue', reason: 'Already reported in an earlier review' },
    ])
  })

  it('keeps an earlier-review title on another path and drops minors when chill', () => {
    const r = selectCandidates(
      [
        { candidate: cand({ path: 'b.ts', title: 'Old issue' }), invalid: undefined },
        { candidate: cand({ title: 'Nit', line: 2, severity: 'minor' }), invalid: undefined },
        { candidate: cand({ title: 'Nit', line: 3, severity: 'minor' }), invalid: undefined },
      ],
      [{ path: 'a.ts', title: 'Old issue' }],
      true,
    )
    expect(r.accepted.map((c) => c.path)).toEqual(['b.ts'])
    // A rejected minor is not "seen", so its twin is rejected for the same reason.
    expect(r.rejected.map((x) => x.reason)).toEqual([
      'Minor issue left out by the chill review profile',
      'Minor issue left out by the chill review profile',
    ])
  })

  it('keeps severity order stable for equal severities', () => {
    const r = selectCandidates(
      ['m1', 'c1', 'm2', 'n1', 'c2'].map((t, i) => ({
        candidate: cand({
          title: t,
          line: i + 1,
          severity: t[0] === 'c' ? 'critical' : t[0] === 'm' ? 'major' : 'minor',
        }),
        invalid: undefined,
      })),
      [],
      false,
    )
    expect(r.accepted.map((c) => c.title)).toEqual(['c1', 'c2', 'm1', 'm2', 'n1'])
  })
})
