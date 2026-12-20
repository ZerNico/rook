import { describe, expect, it } from 'vitest'
import {
  completion,
  coverageOf,
  followUpSummary,
  selectCandidates,
  similarTitles,
  summaryOf,
  walkthroughOf,
} from '../src/assemble'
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
        lines: 1,
      },
    ])
  })

  it('reviews nothing of a stopped part and names the stop', () => {
    const r = coverageOf([a], [{ part: part(a), stopped: 'tools' }], [])
    expect(r).toMatchObject({ groupsCompleted: 0, reviewedLines: 0, filesCompleted: 0 })
    // No line earned credit, so the file is not called partly reviewed.
    expect(r.uncovered).toEqual([
      {
        path: 'a.ts',
        reason: 'not reviewed: stopped early because the tool call limit was reached',
        lines: 3,
      },
    ])
  })

  it('names what ended a conversation with open entries, per entry', () => {
    const d = file('d.ts', [add(1), add(2)])
    const r = coverageOf(
      [a, c, d],
      [
        {
          part: part(a, c, d),
          stopped: 'needs-context',
          cause: 'tokens',
          checked: new Set([2]),
          blocked: new Set([3]),
        },
      ],
      [],
    )
    expect(r.uncovered).toEqual([
      {
        path: 'a.ts',
        reason: 'not reviewed: more context was needed and the token budget ran out',
        lines: 3,
      },
      {
        path: 'c.ts',
        reason: 'partly reviewed: a changed line was longer than the source line limit',
        lines: 1,
      },
      { path: 'd.ts', reason: 'not reviewed: the code it needs could not be read', lines: 2 },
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
    expect(partial.uncovered).toEqual([
      { path: 'a.ts', reason: 'partly reviewed: context limit', lines: 1 },
    ])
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
      {
        path: 'c.ts',
        reason: 'partly reviewed: stopped early because the time limit was reached',
        lines: 1,
      },
      {
        path: 'a.ts',
        reason: 'not reviewed: stopped early because the time limit was reached',
        lines: 3,
      },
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
      uncovered: [{ path: 'a.ts', reason: 'not reviewed: provider error', lines: 3 }],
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

const prose = (synthesis: string | undefined, parts: Array<string>, incomplete: Array<string>) =>
  summaryOf({
    synthesis: synthesis === undefined ? undefined : { summary: synthesis },
    parts: parts.map((summary) => ({ summary })),
    incomplete,
    grouped: true,
  })

describe('summaryOf', () => {
  it('falls back to prose without notes: synthesis, else the parts, then incompleteness', () => {
    expect(prose(' S ', ['a'], [])).toBe('S')
    expect(prose('  ', [' a ', '', 'b'], ['n1', 'n2'])).toBe(
      'a\n\nb\n\nThis review is incomplete. n1 n2',
    )
    expect(prose(undefined, [''], ['n'])).toBe('This review is incomplete. n')
    expect(prose(undefined, ['x'.repeat(5000)], [])).toHaveLength(4000)
    expect(
      summaryOf({ parts: [{ summary: 'Prose.', notes: [] }], incomplete: [], grouped: true }),
    ).toBe('Prose.')
  })

  it('shows an identical part summary once without merging different conditions', () => {
    expect(
      prose(undefined, [' Check retries. ', 'Check retries.', 'Check retries on timeout.'], []),
    ).toBe('Check retries.\n\nCheck retries on timeout.')
  })

  it('merges notes from the synthesis and every part into grouped release notes', () => {
    const summary = summaryOf({
      synthesis: {
        summary: 'Whole change.',
        notes: [
          { kind: 'chore', text: 'Node base image is now pulled from the public ECR mirror.' },
        ],
      },
      parts: [
        {
          summary: 'Part one.',
          notes: [
            {
              kind: 'fix',
              text: 'Browsers no longer download a GeoIP database on proxied launches.',
            },
            { kind: 'chore', text: 'node base image is now pulled from the public ECR mirror' },
          ],
        },
        { summary: 'Part two, from an older answer without notes.' },
      ],
      incomplete: ['Some files were not reviewed because of size limits.'],
      grouped: true,
    })
    expect(summary).toBe(
      [
        '* **Bug Fixes**',
        '  * Browsers no longer download a GeoIP database on proxied launches.',
        '',
        '* **Chores**',
        '  * Node base image is now pulled from the public ECR mirror.',
        '',
        'This review is incomplete. Some files were not reviewed because of size limits.',
      ].join('\n'),
    )
  })

  it('keeps the model summary when trusted instructions set the format', () => {
    expect(
      summaryOf({
        synthesis: { summary: 'Written as the repository asked.', notes: [] },
        parts: [{ summary: 'Part.', notes: [{ kind: 'feature', text: 'Adds export.' }] }],
        incomplete: [],
        grouped: false,
      }),
    ).toBe('Written as the repository asked.')
  })
})

describe('followUpSummary', () => {
  it('never labels a missing summary or a coverage warning as an updated area', () => {
    expect(followUpSummary('', 'Retains lookup.')).toBe(
      'Also in this pull request: Retains lookup.',
    )
    const warning = 'This review is incomplete. 1 possible issue could not be verified.'
    expect(followUpSummary(warning, '')).toBe(warning)
  })

  it('puts the label on its own line before a list and inline before prose', () => {
    const list = '* **New Features**\n  * Adds export.\n\nThis review is incomplete. n'
    expect(followUpSummary(list, 'Earlier text.')).toBe(
      `Updated areas:\n\n${list}\n\nAlso in this pull request: Earlier text.`,
    )
    expect(followUpSummary('Prose.', '')).toBe('Updated areas: Prose.')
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
      { candidate: cand({ title: 'Leak on close', line: 2 }), invalid: undefined },
      { candidate: cand({ title: 'Other', line: 2 }), invalid: undefined },
      { candidate: cand({ title: 'Old  issue', line: 4 }), invalid: undefined },
      { candidate: cand({ title: 'Bad', line: 9 }), invalid: undefined },
      { candidate: cand({ title: 'Crash', line: 5, severity: 'critical' }), invalid: undefined },
      { candidate: cand({ title: 'Nit', line: 6, severity: 'minor' }), invalid: undefined },
    ]
    const r = selectCandidates(screened, [{ path: 'a.ts', title: 'old issue' }], false)
    // A second, different issue on the same line stays. So does the same title on another line.
    expect(r.accepted.map((c) => c.title)).toEqual([
      'Crash',
      'Leak on close',
      'leak',
      'Other',
      'Bad',
      'Nit',
    ])
    expect(r.rejected).toEqual([
      { title: 'Bad', reason: 'Set aside because anchor is not added' },
      { title: 'Leak!', reason: 'Duplicate of another possible issue' },
      { title: 'Old  issue', reason: 'Already reported in an earlier review' },
    ])
  })

  it('requires both anchors in both evidence lists to combine the same failure across lines', () => {
    const a = cand({ line: 12, evidence: ['a.ts:11-12 sets mode', 'a.ts:41 reads mode'] })
    const b = { ...a, line: 41, severity: 'critical' as const }
    const select = (second: Candidate) =>
      selectCandidates(
        [a, second].map((candidate) => ({ candidate, invalid: undefined })),
        [],
        false,
      ).accepted
    expect(select(b)).toEqual([b])
    for (const other of [
      { ...b, trigger: 'Different caller' },
      { ...b, consequence: 'Different failure' },
      { ...b, evidence: ['a.ts:12@base', 'a.ts:41'] },
      { ...b, evidence: ['a.ts:1-41'] },
      { ...b, evidence: ['a.ts:41'] },
      { ...b, path: 'other.ts' },
      { ...b, line: 13, evidence: ['a.ts:12-13'] },
    ]) {
      expect(select(other)).toHaveLength(2)
    }
  })

  it('treats titles as similar when they share at least half of their words', () => {
    expect(similarTitles('Null result', 'null  RESULT!')).toBe(true)
    expect(similarTitles('Null result crashes the caller', 'Caller crashes on a null result')).toBe(
      true,
    )
    expect(
      similarTitles('Lease can expire during a retry', 'Email change replays the invoice'),
    ).toBe(false)
    expect(similarTitles('Null user crashes greeting', 'Session leaks after logout')).toBe(false)
  })

  it('distinguishes findings with non-Latin titles even when their anchors coincide', () => {
    const incoming = ['請求の再送', '件数の計算ミス'].map((title) => ({
      candidate: cand({ title }),
      invalid: undefined,
    }))
    const result = selectCandidates(incoming, [{ path: 'a.ts', title: '請求の再送' }], false)
    expect(result.accepted.map((c) => c.title)).toEqual(['件数の計算ミス'])
    expect(similarTitles('請求の再送', '件数の計算ミス')).toBe(false)
    expect(similarTitles('Cafe\u0301', 'Café')).toBe(true)
  })

  it('keeps an earlier-review title on another path and drops minors when quiet', () => {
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
      'Minor issue left out by the quiet review profile',
      'Minor issue left out by the quiet review profile',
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
