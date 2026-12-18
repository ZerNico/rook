// Offline only: synthetic repositories, a scripted provider and stub judges. No network.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { makeRepo } from '../../evals/repo'
import { startScriptedProvider } from '../../evals/scripted-provider'
import { runEffect, SLICE_ALLOWANCE } from '../../packages/reviewer/src/index'
import { prepare } from '../../packages/reviewer/src/snapshot'
import type { AnswerItem, BenchmarkCase } from './dataset'
import { dataset } from './dataset'
import type { JudgeMessage } from './score'
import type { JudgeCache, Slice, SliceReport, SliceRun, SliceScore, SliceSet } from './slices'
import {
  admit,
  buildSliceSet,
  candidateHash,
  compareSlices,
  formatComparison,
  hunkSpan,
  MAX_SLICE_LINES,
  runSlice,
  scoreSlices,
  selectSlices,
  sliceProblems,
  slicesForCase,
  summarizeSlices,
  tokensOf,
  UNLABELED_SLICES,
} from './slices'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn()
  }
})

const answer = (over: Partial<AnswerItem> = {}): AnswerItem => ({
  id: '1',
  path: 'src/a.ts',
  start: 12,
  end: 12,
  category: 'logic',
  issue: 'The value is used before it is checked',
  link: 'https://github.com/example/repo/pull/1#discussion_r1',
  ...over,
})

const benchCase = (over: Partial<BenchmarkCase> = {}): BenchmarkCase => ({
  id: 'example-1',
  repo: 'example/repo',
  pr: 1,
  title: 'Add a feature',
  language: 'TypeScript',
  license: 'MIT',
  base: 'a'.repeat(40),
  head: 'b'.repeat(40),
  changedFiles: 3,
  additions: 10,
  deletions: 1,
  heldOut: false,
  answers: [answer()],
  excluded: [],
  unaddressed: [],
  ...over,
})

/** A file whose hunks add the given head line ranges. */
const source = (path: string, ...added: Array<[number, number]>) => ({
  path,
  hunks: added.map(([from, to]) => ({
    header: `@@ -${from},0 +${from},${to - from + 1} @@`,
    lines: Array.from({ length: to - from + 1 }, (_, i) => ({
      kind: 'add' as const,
      newLine: from + i,
    })),
  })),
})

describe('slice extraction', () => {
  it('takes the hunk at an item and lets items of one hunk share a slice', () => {
    const c = benchCase({
      answers: [
        answer({ id: '1', start: 12, end: 12 }),
        answer({ id: '2', start: 18, end: 19 }),
        answer({ id: '3', start: 105, end: 105 }),
        // Just below a hunk: the location rule still reaches it.
        answer({ id: '4', path: 'src/b.ts', start: 34, end: 34 }),
        answer({ id: '5', path: 'src/gone.ts' }),
        answer({ id: '6', path: 'src/b.ts', start: 300, end: 300 }),
      ],
    })
    const files = [source('src/a.ts', [10, 20], [100, 110]), source('src/b.ts', [1, 30])]
    const made = slicesForCase(c, files, new Set(['2']))
    expect(made.labeled).toEqual([
      {
        case: 'example-1',
        path: 'src/a.ts',
        start: 10,
        end: 20,
        kind: 'labeled',
        items: [
          { id: '1', group: 'missed' },
          { id: '2', group: 'found' },
        ],
      },
      {
        case: 'example-1',
        path: 'src/a.ts',
        start: 100,
        end: 110,
        kind: 'labeled',
        items: [{ id: '3', group: 'missed' }],
      },
      {
        case: 'example-1',
        path: 'src/b.ts',
        start: 1,
        end: 30,
        kind: 'labeled',
        items: [{ id: '4', group: 'missed' }],
      },
    ])
    expect(made.unsliced.map((u) => [u.id, u.reason])).toEqual([
      ['5', 'file not among the prepared changes'],
      ['6', 'no changed hunk at the commented lines'],
    ])
  })

  it('cuts a large hunk to a window around its items and keeps far items apart', () => {
    const c = benchCase({
      answers: [
        answer({ id: '1', start: 500, end: 504 }),
        answer({ id: '2', start: 520, end: 520 }),
        answer({ id: '3', start: 5, end: 5 }),
        answer({ id: '4', start: 995, end: 1000 }),
      ],
    })
    const { labeled } = slicesForCase(c, [source('src/a.ts', [1, 1000])], new Set())
    expect(labeled.map((s) => [s.start, s.end, s.items.map((i) => i.id)])).toEqual([
      [1, MAX_SLICE_LINES, ['3']],
      // Items 1 and 2 are close enough for one window, centered on both.
      [510 - MAX_SLICE_LINES / 2, 509 + MAX_SLICE_LINES / 2, ['1', '2']],
      [1001 - MAX_SLICE_LINES, 1000, ['4']],
    ])
    // Too far apart for one window: each item gets its own, though the windows overlap.
    const apart = benchCase({
      answers: [
        answer({ id: '1', start: 400, end: 400 }),
        answer({ id: '2', start: 570, end: 570 }),
      ],
    })
    expect(
      slicesForCase(apart, [source('src/a.ts', [1, 1000])], new Set()).labeled.map((s) => [
        s.start,
        s.items.map((i) => i.id),
      ]),
    ).toEqual([
      [400 - MAX_SLICE_LINES / 2, ['1']],
      [570 - MAX_SLICE_LINES / 2, ['2']],
    ])
    for (const s of labeled) {
      expect(s.end - s.start + 1).toBeLessThanOrEqual(MAX_SLICE_LINES)
    }
  })

  it('offers only hunks no comment touched as unlabeled slices', () => {
    const c = benchCase({
      answers: [answer({ start: 12, end: 12 })],
      unaddressed: [{ path: 'src/b.ts', line: 45, severity: 'minor', link: '' }],
      excluded: [{ id: '9', path: 'src/c.ts', line: 3, reason: 'wording', link: '' }],
    })
    const files = [
      source('src/a.ts', [10, 20], [200, 230]),
      // A comment a few lines above still touches the hunk.
      source('src/b.ts', [50, 70]),
      source('src/c.ts', [1, 40]),
      // Too few added lines to say anything.
      source('src/d.ts', [1, 4]),
      source('src/e.ts', [1, 400]),
    ]
    expect(
      slicesForCase(c, files, new Set()).unlabeled.map((s) => [s.path, s.start, s.end]),
    ).toEqual([
      ['src/a.ts', 200, 230],
      ['src/e.ts', 1, MAX_SLICE_LINES],
    ])
    expect(
      hunkSpan({ header: '@@ -7,2 +6,0 @@', lines: [{ kind: 'del' }, { kind: 'del' }] }),
    ).toEqual([6, 6])
  })

  it('builds the same set from the same seed and spreads unlabeled slices over the cases', () => {
    const cases = ['a', 'b', 'c'].map((id) => ({
      case: benchCase({ id, answers: [answer({ id: `${id}1` })] }),
      files: [
        source('src/a.ts', [10, 20]),
        ...Array.from({ length: 8 }, (_, i) => source(`src/free${i}.ts`, [1, 30])),
      ],
    }))
    const set = buildSliceSet(cases, new Set(['b1']), 7)
    expect(buildSliceSet(cases, new Set(['b1']), 7)).toEqual(set)
    expect(buildSliceSet(cases, new Set(['b1']), 8)).not.toEqual(set)
    expect(
      sliceProblems(
        set,
        cases.map((c) => c.case),
      ),
    ).toEqual([])
    expect(set.slices.filter((s) => s.kind === 'labeled').map((s) => s.id)).toEqual([
      'a:1',
      'b:1',
      'c:1',
    ])
    const unlabeled = set.slices.filter((s) => s.kind === 'unlabeled')
    expect(unlabeled).toHaveLength(UNLABELED_SLICES)
    const perCase = ['a', 'b', 'c'].map((id) => unlabeled.filter((s) => s.case === id).length)
    expect(Math.max(...perCase) - Math.min(...perCase)).toBeLessThanOrEqual(1)
    expect(set.slices.find((s) => s.id === 'b:1')?.items).toEqual([{ id: 'b1', group: 'found' }])
  })

  it('never builds from a held-out case', () => {
    expect(() =>
      buildSliceSet([{ case: benchCase({ heldOut: true }), files: [] }], new Set()),
    ).toThrow(/development cases only/)
  })
})

describe('the checked-in slice set', () => {
  const set: SliceSet = JSON.parse(
    readFileSync(join(import.meta.dirname, 'slices-v1.json'), 'utf8'),
  )

  it('covers every development item once and no held-out case', () => {
    expect(sliceProblems(set)).toEqual([])
    const dev = dataset.filter((c) => !c.heldOut)
    const held = new Set(dataset.filter((c) => c.heldOut).map((c) => c.id))
    expect(set.slices.some((s) => held.has(s.case))).toBe(false)
    const items = set.slices.flatMap((s) => s.items.map((i) => i.id))
    expect([...items, ...set.unsliced.map((u) => u.id)].sort()).toEqual(
      dev.flatMap((c) => c.answers.map((a) => a.id)).sort(),
    )
    expect(set.slices.filter((s) => s.kind === 'unlabeled')).toHaveLength(UNLABELED_SLICES)
    // Every item sits inside its slice or within the location rule of it.
    for (const s of set.slices) {
      const c = dev.find((x) => x.id === s.case)
      for (const item of s.items) {
        const a = c?.answers.find((x) => x.id === item.id)
        expect(a && a.start <= s.end + 10 && a.end >= s.start - 10, `${s.id}/${item.id}`).toBe(true)
      }
    }
  })

  it('selects by slice, case or item id and limits one case at a time', () => {
    const [first] = set.slices
    const item = set.slices.find((s) => s.items.length)?.items[0]?.id ?? ''
    expect(selectSlices(set, [first.id]).map((s) => s.id)).toEqual([first.id])
    expect(selectSlices(set, [first.case]).every((s) => s.case === first.case)).toBe(true)
    expect(selectSlices(set, [item]).flatMap((s) => s.items.map((i) => i.id))).toContain(item)
    expect(selectSlices(set, ['nothing'])).toEqual([])
    const few = selectSlices(set, [], 5)
    expect(few).toHaveLength(5)
    expect(new Set(few.map((s) => s.case)).size).toBe(5)
    expect(selectSlices(set, [], 5)).toEqual(few)
  })
})

const slice = (over: Partial<Slice> = {}): Slice => ({
  id: 'example-1:1',
  case: 'example-1',
  path: 'src/a.ts',
  start: 10,
  end: 20,
  kind: 'labeled',
  items: [{ id: '1', group: 'missed' }],
  ...over,
})

const proposal = (line: number, title = `Problem at ${line}`) => ({
  path: 'src/a.ts',
  line,
  title,
  severity: 'major' as const,
  trigger: 'Any call.',
  consequence: 'Wrong value.',
  explanation: 'The value is read too early.',
  evidence: [`src/a.ts:${line} reads it`],
  suggestion: null,
})

const row = (over: Partial<SliceRun> = {}): SliceRun => ({
  id: 'example-1:1',
  state: 'done',
  candidates: [],
  setAside: [],
  reads: [],
  requests: 3,
  toolCalls: 2,
  inputTokens: 900,
  outputTokens: 100,
  ms: 2000,
  hunks: [[10, 20]],
  excerpts: {},
  ...over,
})

/** A judge that calls a pair the same when the candidate's title says so, and counts questions. */
const stubJudge = (same: (prompt: string) => boolean | undefined) => {
  const asked: Array<Array<JudgeMessage>> = []
  return {
    asked,
    judge: {
      match: async (m: Array<JudgeMessage>) => {
        asked.push(m)
        const verdict = same(m[1].content)
        return verdict === undefined ? undefined : { same: verdict, reason: 'stub' }
      },
    },
  }
}

describe('slice scoring', () => {
  const cases = [
    benchCase({ answers: [answer({ id: '1' }), answer({ id: '2', start: 300, end: 300 })] }),
  ]

  it('counts an item as proposed only for a judged match at the same place', async () => {
    const slices = [
      slice({
        items: [
          { id: '1', group: 'missed' },
          { id: '2', group: 'found' },
        ],
      }),
    ]
    const rows = [
      row({
        // Same hunk as item 1, other problem. Same hunk, the defect. Elsewhere in the file.
        candidates: [proposal(11), proposal(19, 'the defect'), proposal(150, 'the defect')],
        setAside: [{ title: 'x', reason: 'y' }],
      }),
    ]
    const { judge, asked } = stubJudge((p) => p.includes('the defect'))
    const cache: JudgeCache = { version: 1, verdicts: {} }
    const { scores, stats } = await scoreSlices(slices, rows, cases, judge, cache)
    expect(scores[0]).toMatchObject({
      state: 'done',
      candidates: 3,
      setAside: 1,
      tokens: 1000,
      items: [
        { id: '1', group: 'missed', proposed: true, nearby: 2 },
        // Nothing was proposed near item 2, so the judge was never asked about it.
        { id: '2', group: 'found', proposed: false, nearby: 0 },
      ],
    })
    expect(asked).toHaveLength(2)
    expect(stats).toEqual({ asked: 2, cached: 0, unparsed: 0 })
    // Neither text is labelled with its source.
    expect(asked[0][1].content).not.toMatch(/rook|coderabbit|slice/i)
  })

  it('judges an identical pair once across runs', async () => {
    const slices = [slice()]
    const first = stubJudge(() => true)
    const cache: JudgeCache = { version: 1, verdicts: {} }
    const rows = [row({ candidates: [proposal(12, 'the defect')] })]
    await scoreSlices(slices, rows, cases, first.judge, cache)
    expect(first.asked).toHaveLength(1)
    expect(Object.keys(cache.verdicts)).toEqual([`${candidateHash(rows[0].candidates[0])}:1`])

    // A later run proposes the same text again, and one new candidate.
    const second = stubJudge(() => false)
    const again = [row({ candidates: [proposal(12, 'the defect'), proposal(13, 'another')] })]
    const { scores, stats } = await scoreSlices(slices, again, cases, second.judge, cache)
    expect(second.asked).toHaveLength(1)
    expect(second.asked[0][1].content).toContain('another')
    expect(stats).toEqual({ asked: 1, cached: 1, unparsed: 0 })
    expect(scores[0].items[0]).toMatchObject({ proposed: true, nearby: 2 })
    // The same text at another line or for another item is another pair.
    expect(candidateHash(proposal(12, 't'))).not.toBe(candidateHash(proposal(13, 't')))
  })

  it('does not cache an answer the judge could not give', async () => {
    const cache: JudgeCache = { version: 1, verdicts: {} }
    const rows = [row({ candidates: [proposal(12)] })]
    const none = stubJudge(() => undefined)
    const { scores, stats } = await scoreSlices([slice()], rows, cases, none.judge, cache)
    expect(stats.unparsed).toBe(1)
    expect(cache.verdicts).toEqual({})
    expect(scores[0].items[0].proposed).toBe(false)
    const { scores: missing } = await scoreSlices(
      [slice({ id: 'x:1' })],
      rows,
      cases,
      none.judge,
      cache,
    )
    expect(missing[0]).toMatchObject({ state: 'not-run', candidates: 0 })
  })
})

const scored = (
  id: string,
  items: Array<[string, 'missed' | 'found', boolean]>,
  over: Partial<SliceScore> = {},
): SliceScore => ({
  id,
  case: id.split(':')[0],
  kind: items.length ? 'labeled' : 'unlabeled',
  state: 'done',
  candidates: 2,
  setAside: 0,
  requests: 3,
  toolCalls: 2,
  tokens: 1000,
  ms: 1000,
  items: items.map(([item, group, proposed]) => ({ id: item, group, proposed, nearby: 1 })),
  ...over,
})

const report = (slices: Array<SliceScore>, over: Partial<SliceReport> = {}): SliceReport => ({
  schema: 1,
  generated: '2026-12-18',
  allowance: SLICE_ALLOWANCE,
  descriptions: false,
  wallMs: 60_000,
  tokens: { investigation: slices.reduce((n, s) => n + s.tokens, 0), judge: 500 },
  judge: { asked: 0, cached: 0, unparsed: 0 },
  slices,
  ...over,
})

describe('slice comparison', () => {
  const baseline = report([
    scored('a:1', [
      ['1', 'missed', false],
      ['2', 'missed', true],
    ]),
    scored('a:2', [['3', 'found', true]]),
    scored('a:3', [['4', 'found', false]]),
    scored('a:u1', [], { candidates: 1 }),
    scored('b:1', [['5', 'missed', true]]),
  ])

  it('summarizes one run', () => {
    expect(summarizeSlices(baseline)).toMatchObject({
      slices: 5,
      ran: 5,
      missed: { n: 2, total: 3, rate: 0.667 },
      found: { n: 1, total: 2, rate: 0.5 },
      candidates: 9,
      candidatesPerSlice: 1.8,
      unlabeled: { slices: 1, proposals: 1, slicesWithProposals: 1 },
      tokens: 5500,
      wallSeconds: 60,
    })
  })

  it('pairs items and lists what a run gained and lost', () => {
    const run = report([
      scored('a:1', [
        ['1', 'missed', true],
        ['2', 'missed', false],
      ]),
      scored('a:2', [['3', 'found', false]]),
      scored('a:3', [['4', 'found', true]]),
      scored('a:u1', [], { candidates: 3 }),
      // Did not finish in this run: left out on both sides, never counted as lost.
      scored('b:1', [['5', 'missed', false]], { state: 'failed' }),
      scored('c:1', [['6', 'missed', true]]),
    ])
    const c = compareSlices(baseline, run)
    expect(c.pairedSlices).toBe(4)
    expect(c.unpaired).toEqual({ baselineOnly: 1, runOnly: 1 })
    expect(c.baseline.missed).toMatchObject({ n: 1, total: 2 })
    expect(c.run.missed).toMatchObject({ n: 1, total: 2 })
    expect(c.missed).toEqual({ gained: ['1'], lost: ['2'] })
    expect(c.found).toEqual({ gained: ['4'], lost: ['3'] })
    expect(c.baseline.unlabeled.proposals).toBe(1)
    expect(c.run.unlabeled.proposals).toBe(3)
    const text = formatComparison(c)
    expect(text).toMatch(/missed items proposed\s+1\/2\s+1\/2\n/)
    expect(text).toContain('missed group gained: 1')
    expect(text).toContain('found group lost: 3')
    expect(text).toContain('left out: 1 only in the baseline, 1 only in the run')
  })

  it('finds no movement between a run and itself', () => {
    const c = compareSlices(baseline, baseline)
    expect([c.missed, c.found]).toEqual([
      { gained: [], lost: [] },
      { gained: [], lost: [] },
    ])
    expect(formatComparison(c)).toContain('missed group gained: none')
  })
})

describe('token stop', () => {
  it('counts every running slice at its full allowance', () => {
    expect(admit(0, 0, 100, 1000)).toBe('start')
    expect(admit(700, 2, 100, 1000)).toBe('start')
    // Two running slices could still use 200: a third would not fit under the stop.
    expect(admit(750, 2, 100, 1000)).toBe('wait')
    expect(admit(950, 0, 100, 1000)).toBe('stop')
    expect(admit(1000, 0, 100, 1000)).toBe('stop')
  })

  it('adds investigation and judge tokens', () => {
    expect(
      tokensOf({
        rows: [row(), row({ inputTokens: 50, outputTokens: 5 })],
        judge: { requests: 2, inputTokens: 300, outputTokens: 20 },
      }),
    ).toEqual({ investigation: 1055, judge: 320 })
    // A failed attempt that was run again stays in the total.
    expect(
      tokensOf({
        rows: [row()],
        judge: { requests: 0, inputTokens: 0, outputTokens: 0 },
        repeated: 7,
      }),
    ).toEqual({ investigation: 1007, judge: 0 })
  })
})

describe('running one slice', () => {
  const BASE = `${Array.from({ length: 30 }, (_, i) => `export const v${i + 1} = ${i + 1}`).join('\n')}\n`
  const HEAD = BASE.replace('export const v12 = 12', 'export const v12 = v13 + 1')

  it('records the candidates, the usage and what the judge needs, and no key', async () => {
    const provider = await startScriptedProvider((req) =>
      req.response_format
        ? {
            content: JSON.stringify({
              summary: 'One value.',
              notes: [],
              walkthrough: [],
              candidates: [proposal(12, 'v12 reads v13 before it exists')],
            }),
          }
        : { content: 'done' },
    )
    const repo = makeRepo({ base: { 'src/a.ts': BASE }, changes: [{ 'src/a.ts': HEAD }] })
    cleanup.push(() => provider.close(), repo.cleanup)
    const c = benchCase({
      base: repo.commits.base ?? 'main',
      head: repo.commits.feature ?? 'feature',
    })
    const snap = await runEffect(prepare({ cwd: repo.dir, base: 'main', head: 'feature' }))
    const made = await runSlice(
      repo.dir,
      { ...c, base: snap.mergeBase, head: snap.head },
      slice({ start: 9, end: 15 }),
      {
        model: { baseUrl: provider.baseUrl, model: 'scripted', apiKey: 'secret-key' },
        allowance: { ...SLICE_ALLOWANCE, wallSeconds: 60 },
        unifiedDiff: snap.unifiedDiff,
      },
    )
    expect(made).toMatchObject({ id: 'example-1:1', state: 'done', requests: 2, toolCalls: 0 })
    expect(made.candidates.map((x) => x.line)).toEqual([12])
    expect(made.hunks).toEqual([[9, 15]])
    expect(made.excerpts['src/a.ts:12']?.head).toContain('export const v12 = v13 + 1')
    expect(JSON.stringify(made)).not.toContain('secret-key')

    const { judge, asked } = stubJudge(() => true)
    const { scores } = await scoreSlices([slice({ start: 9, end: 15 })], [made], [c], judge, {
      version: 1,
      verdicts: {},
    })
    expect(scores[0].items).toEqual([{ id: '1', group: 'missed', proposed: true, nearby: 1 }])
    expect(asked[0][1].content).toContain('export const v12 = v13 + 1')
  })

  it('marks a provider failure so a rerun repeats the slice', async () => {
    const provider = await startScriptedProvider(() => ({
      status: 500,
      body: { error: { message: 'down' } },
    }))
    const repo = makeRepo({ base: { 'src/a.ts': BASE }, changes: [{ 'src/a.ts': HEAD }] })
    cleanup.push(() => provider.close(), repo.cleanup)
    const snap = await runEffect(prepare({ cwd: repo.dir, base: 'main', head: 'feature' }))
    const options = {
      model: { baseUrl: provider.baseUrl, model: 'scripted' },
      allowance: { ...SLICE_ALLOWANCE, wallSeconds: 60 },
      unifiedDiff: snap.unifiedDiff,
    }
    const c = { ...benchCase(), base: snap.mergeBase, head: snap.head }
    expect(await runSlice(repo.dir, c, slice({ start: 9, end: 15 }), options)).toMatchObject({
      state: 'failed',
      candidates: [],
    })
    // A slice the review would not show is a failure too, with nothing sent.
    const sent = provider.requests.length
    expect(await runSlice(repo.dir, c, slice({ path: 'src/none.ts' }), options)).toMatchObject({
      state: 'failed',
      requests: 0,
    })
    expect(provider.requests).toHaveLength(sent)
  })
})
