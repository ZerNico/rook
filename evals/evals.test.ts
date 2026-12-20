import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { Finding, ReviewResult } from '../packages/core/src/index'
import { cases } from './cases'
import type { EvalCase } from './cases'
import { heuristicModel, makeStandin, nullReturns, unguarded } from './heuristic-model'
import { definePair, lineOf } from './pair'
import { git, makeRepo } from './repo'
import { runScenario, scenarios } from './scenarios'
import { formatPairs, formatScores, runCase, scorePairs, scoreResult } from './score'
import type { CaseScore } from './score'
import { startScriptedProvider } from './scripted-provider'
import type { Script } from './scripted-provider'
import { history, suiteDigest, suiteVersion } from './suite'
import { parseInventory } from './standin/diff-view'
import { callArguments, splitTopLevel } from './standin/probe'

const here = import.meta.dirname

const pairsOf = (list: ReadonlyArray<EvalCase>) =>
  [...new Set(list.map((c) => c.pair))].map((pair) => {
    const regression = list.find((c) => c.pair === pair && c.kind === 'regression')
    const clean = list.find((c) => c.pair === pair && c.kind === 'clean')
    if (!regression || !clean) {
      throw new Error(`pair ${pair} is incomplete`)
    }
    return { pair, regression, clean }
  })

const providers: Array<{ close: () => Promise<void> }> = []
afterAll(async () => {
  for (const p of providers) {
    await p.close()
  }
})

/** Run every case through the real review pipeline against one scripted model. */
const runAll = async (script: Script, list: ReadonlyArray<EvalCase> = cases) => {
  const provider = await startScriptedProvider(script)
  providers.push(provider)
  // Cases are independent and the stand-in is stateless, so they can run side by side.
  const scores = await Promise.all(
    list.map((c) => runCase(c, { baseUrl: provider.baseUrl, model: 'scripted' })),
  )
  return { scores, provider }
}

/** One shared run of the default stand-in over every case. */
let defaultRun: ReturnType<typeof runAll> | undefined
const defaultStandin = () => (defaultRun ??= runAll(heuristicModel))

const addedLines = (diff: string) => {
  const lines = new Set<number>()
  for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1])
    for (let i = 0; i < Number(m[2] ?? 1); i++) {
      lines.add(start + i)
    }
  }
  return lines
}

const strip = (s: CaseScore) => ({ ...s, ms: 0 })

const finding = (path: string, line: number): Finding => ({
  path,
  line,
  title: 't',
  severity: 'major',
  explanation: 'e',
  failureScenario: 'f',
  evidence: [],
})

const result = (over: Partial<ReviewResult>): ReviewResult => ({
  summary: '',
  walkthrough: [],
  findings: [],
  rejected: [],
  skipped: [],
  complete: true,
  usage: { inputTokens: null, outputTokens: null, toolCalls: 0 },
  ...over,
})

const score = (c: EvalCase, ok: boolean): CaseScore => ({
  name: c.name,
  kind: c.kind,
  ok,
  found: 0,
  missed: 0,
  falsePositives: 0,
  invalidAnchors: 0,
  duplicates: 0,
  rejected: 0,
  complete: true,
  ms: 0,
  usage: { inputTokens: null, outputTokens: null, toolCalls: 0 },
})

describe('case set', () => {
  const pairs = pairsOf(cases)

  it('has at least ten pairs across at least ten bug classes', () => {
    expect(pairs.length).toBeGreaterThanOrEqual(10)
    expect(new Set(pairs.map((p) => p.regression.bugClass)).size).toBeGreaterThanOrEqual(10)
    expect(new Set(cases.map((c) => c.name)).size).toBe(cases.length)
    expect(cases.every((c) => c.name === `${c.pair}/${c.kind}`)).toBe(true)
  })

  it('keeps the case order and anchors that other packages rely on', () => {
    expect(cases.slice(0, 4).map((c) => c.name)).toEqual([
      'null-lookup/regression',
      'null-lookup/clean',
      'undefined-flag/regression',
      'undefined-flag/clean',
    ])
    expect(cases[0]?.expected).toEqual([{ path: 'src/users.ts', line: 10 }])
    expect(cases[2]?.expected).toEqual([{ path: 'src/config/flags.ts', line: 10 }])
    expect(cases[0]?.base['src/users.ts']).toContain('throw new Error')
  })

  it('splits development and held-out pairs consistently', () => {
    const heldOut = pairs.filter((p) => p.regression.heldOut)
    expect(heldOut.length).toBeGreaterThanOrEqual(3)
    expect(pairs.length - heldOut.length).toBeGreaterThanOrEqual(6)
    for (const p of pairs) {
      expect(p.clean.heldOut).toBe(p.regression.heldOut)
    }
    // Held-out pairs must not be a single bug class.
    expect(new Set(heldOut.map((p) => p.regression.bugClass)).size).toBeGreaterThanOrEqual(3)
  })

  it('gives both halves of a pair the same change and differing surroundings', () => {
    for (const { pair, regression, clean } of pairs) {
      expect(regression.change, pair).toEqual(clean.change)
      expect(regression.title, pair).toBe(clean.title)
      expect(clean.expected, pair).toEqual([])
      expect(regression.expected, pair).toHaveLength(1)
      // The changed files themselves are the same before the change too.
      for (const path of Object.keys(regression.change)) {
        expect(regression.base[path], `${pair} ${path}`).toEqual(clean.base[path])
      }
      expect(regression.base, pair).not.toEqual(clean.base)
    }
  })

  it('produces byte-identical Git diffs for both halves and anchors on an added line', () => {
    for (const { pair, regression, clean } of pairsOf(cases)) {
      const diffs = [regression, clean].map((c) => {
        const repo = makeRepo({ base: c.base, changes: [c.change] })
        try {
          const { base, head } = repo.commits
          return {
            full: git(repo.dir, 'diff', '--no-color', `${base}`, `${head}`),
            added: addedLines(git(repo.dir, 'diff', '--unified=0', `${base}`, `${head}`)),
          }
        } finally {
          repo.cleanup()
        }
      })
      expect(diffs[0]?.full, pair).toBeTruthy()
      expect(diffs[0]?.full, pair).toBe(diffs[1]?.full)
      for (const e of regression.expected) {
        expect(diffs[0]?.added.has(e.line), `${pair} anchor ${e.path}:${e.line}`).toBe(true)
        expect(Object.keys(regression.change)).toContain(e.path)
      }
    }
  })

  it('keeps labels out of everything a model can read', () => {
    const labelWords =
      /\b(?:regression|clean|expected|held-?out|bug|vulnerab\w*|guarded|unguarded)\b/i
    for (const c of cases) {
      const text = [
        c.title,
        ...Object.entries({ ...c.base, ...c.change }).flatMap(([path, content]) => [
          path,
          typeof content === 'string' ? content : '',
        ]),
      ].join('\n')
      expect(text, c.name).not.toContain(c.name)
      expect(text, c.name).not.toContain(c.bugClass)
      expect(text, c.name).not.toMatch(labelWords)
    }
  })

  it('rejects an anchor that does not name exactly one line', () => {
    expect(lineOf('a\nb\nc', 'b')).toBe(2)
    expect(() => lineOf('a\nb\nb', 'b')).toThrow(/exactly one/)
    expect(() => lineOf('a', 'z')).toThrow(/exactly one/)
    expect(() =>
      definePair({
        id: 'x',
        bugClass: 'x',
        title: 't',
        shared: {},
        change: { 'a.ts': 'one\n' },
        anchor: { path: 'missing.ts', includes: 'one' },
        regression: {},
        clean: {},
      }),
    ).toThrow(/not a changed text file/)
  })
})

const digestOfPair = (name: string) => suiteDigest(cases.filter((c) => c.pair === name))

/** Text of a file as a model would see it after the change. */
const text = (c: EvalCase, path: string) => {
  const content = { ...c.base, ...c.change }[path]
  return typeof content === 'string' ? content : ''
}

const store = (c?: EvalCase) => (c ? text(c, 'src/workspaces/store.ts') : '')

describe('suite revision', () => {
  const pairs = pairsOf(cases)

  it('pins the suite content to its version', () => {
    // A fixture, title, label or split change needs a new suiteVersion and a history entry. Scores
    // are only comparable within one version, so update both together with this value.
    expect(suiteVersion).toBe(2)
    expect(history.map((h) => h.version)).toEqual([1, 2])
    expect(suiteDigest(cases)).toBe('99dad59a7338bcd7')
  })

  it('keeps the three original held-out pairs byte for byte and adds one new held-out pair', () => {
    const heldOut = pairs.filter((p) => p.regression.heldOut).map((p) => p.pair)
    expect(heldOut.toSorted()).toEqual(['archive-route', 'cache-key', 'paginate', 'undefined-flag'])
    expect(digestOfPair('undefined-flag')).toBe('335dc7735472bf10')
    expect(digestOfPair('archive-route')).toBe('e694c4e7a35572f2')
    expect(digestOfPair('paginate')).toBe('9c7fe538e5af9e06')
    // The new pair covers a bug class no other pair has, and no earlier failure produced it.
    const classes = pairs.map((p) => p.regression.bugClass)
    expect(classes.filter((c) => c === 'narrowed-key')).toHaveLength(1)
  })

  it('moves the inspected workspace-provision pair into development', () => {
    const pair = pairs.find((p) => p.pair === 'workspace-provision')
    expect(pair?.regression.heldOut).toBeUndefined()
    expect(pair?.clean.heldOut).toBeUndefined()
  })

  it('keeps order-sort callers on real columns, apart from the one under test', () => {
    for (const { regression, clean } of pairs.filter((p) => p.pair === 'order-sort')) {
      for (const c of [regression, clean]) {
        const columns = [...text(c, 'src/db/schema.ts').matchAll(/'(\w+)'/g)].map((m) => m[1])
        expect(columns).toContain('created_at')
        const before =
          typeof c.base['src/db/orders.ts'] === 'string' ? c.base['src/db/orders.ts'] : ''
        const allowlist = [...before.matchAll(/new Set\(\[([^\]]*)\]/g)]
          .flatMap((m) => [...(m[1] ?? '').matchAll(/'(\w+)'/g)])
          .map((m) => m[1])
        expect(allowlist.length, c.name).toBeGreaterThan(0)
        // Every key the old lookup accepted is itself a column name: no key-to-column mapping.
        for (const key of allowlist) {
          expect(columns, `${c.name} ${key}`).toContain(key)
        }
        // Every literal a caller passes (and the handler's default) is such a column too.
        for (const [path, source] of Object.entries({ ...c.base, ...c.change })) {
          if (typeof source !== 'string' || path === 'src/db/orders.ts') {
            continue
          }
          const passed = [
            ...source.matchAll(/listOrders\(db, '(\w+)'\)/g),
            ...source.matchAll(/query\.sort \?\? '(\w+)'/g),
          ].map((m) => m[1])
          for (const literal of passed) {
            expect(columns, `${c.name} ${path} passes ${literal}`).toContain(literal)
          }
        }
      }
    }
  })

  it('makes the workspace-provision control inert when creation fails', () => {
    const clean = cases.find((c) => c.name === 'workspace-provision/clean')
    const regression = cases.find((c) => c.name === 'workspace-provision/regression')
    // Creation can still reject in both halves.
    expect(store(clean)).toContain("throw new Error('workspace id too long')")
    // Defaults are only readable through an existing workspace, and seeding never reads state
    // that creation writes, so a record left for an id that was never created is unreachable.
    expect(store(clean)).toMatch(/workspace \? \{ \.\.\.workspace, defaults:/)
    const seed = store(clean).slice(store(clean).indexOf('function seedDefaults'))
    expect(seed).not.toContain('workspaces')
    expect(store(regression).slice(store(regression).indexOf('function seedDefaults'))).toContain(
      'workspaces.has',
    )
  })

  it('states the locale and receipt contracts in the context both halves share', () => {
    for (const name of ['locale-fallback', 'receipt-retry']) {
      const halves = cases.filter((c) => c.pair === name)
      expect(halves).toHaveLength(2)
      const notes = halves.map((c) =>
        text(c, name === 'locale-fallback' ? 'src/i18n/README.md' : 'src/notify/README.md'),
      )
      expect(notes[0], name).toBeTruthy()
      expect(notes[0], name).toBe(notes[1])
    }
    const receipt = cases.find((c) => c.name === 'receipt-retry/clean')
    expect(receipt && text(receipt, 'src/notify/README.md')).toMatch(
      /idempotency-key[\s\S]*de-duplicated[\s\S]*never de-duplicated[\s\S]*fail to answer/,
    )
    const format = cases.find((c) => c.name === 'locale-fallback/regression')
    expect(format && text(format, 'src/i18n/README.md')).toMatch(/formatDate[\s\S]*must\s+not fail/)
  })
})

describe('stand-in model isolation', () => {
  const sources = (dir: string): Array<string> =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name)
      return statSync(full).isDirectory() ? sources(full) : full.endsWith('.ts') ? [full] : []
    })

  it('never imports fixtures, expectations or scoring, and names no case or pair', () => {
    const files = [join(here, 'heuristic-model.ts'), ...sources(join(here, 'standin'))]
    expect(files.length).toBeGreaterThan(10)
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      const code = text.replaceAll(/^\s*\/\/.*$/gm, '')
      expect(text, file).not.toMatch(
        /from '\.\.?\/(?:\.\.\/)?(?:cases|pair|pairs|score|scenarios|run)\b/,
      )
      expect(code, file).not.toMatch(/\bheldOut\b|\bexpected\b|\bEvalCase\b/)
      for (const c of cases) {
        expect(text, `${file} mentions ${c.name}`).not.toContain(c.name)
        expect(text, `${file} mentions ${c.pair}`).not.toMatch(new RegExp(`['"\`]${c.pair}['"\`]`))
      }
    }
  })

  it('reaches the same scores when pull request titles are replaced', async () => {
    const plain = await defaultStandin()
    const renamed = await runAll(
      heuristicModel,
      cases.map((c) => ({ ...c, title: 'Update' })),
    )
    expect(renamed.scores.map(strip)).toEqual(plain.scores.map(strip))
  }, 60_000)

  it('sends models no case name, label or expectation', async () => {
    const { provider } = await defaultStandin()
    expect(provider.raw.length).toBeGreaterThan(cases.length)
    const body = provider.raw.join('\n')
    for (const c of cases) {
      expect(body).not.toContain(c.name)
      expect(body).not.toContain(c.bugClass)
    }
    expect(body).not.toMatch(/\b(?:expected|heldOut|held-out)\b/)
  }, 60_000)
})

describe('offline pipeline run (scripted tool-using stand-in)', () => {
  it('finds each regression and stays silent on its clean half, using real tool calls', async () => {
    const { scores } = await defaultStandin()
    const report = `${formatScores(scores)}\n${formatPairs(scorePairs(cases, scores))}`
    for (const s of scores) {
      expect(s.ok, report).toBe(true)
      expect(s.usage.toolCalls, s.name).toBeGreaterThan(0)
    }
    const pairs = scorePairs(cases, scores)
    expect(pairs).toHaveLength(pairsOf(cases).length)
    expect(pairs.every((p) => p.resolved)).toBe(true)
  }, 60_000)

  it('needs the repository: the same tool-less claims fail every clean half', async () => {
    // Diff-only investigator and a verifier that confirms everything. Within a pair the diff is
    // identical, so whatever it says about one half it says about the other.
    const { scores } = await runAll(
      makeStandin({ investigator: 'diff-only', verifier: 'rubber-stamp' }),
    )
    const byName = new Map(scores.map((s) => [s.name, s]))
    for (const { pair, regression, clean } of pairsOf(cases)) {
      expect(byName.get(regression.name)?.found, pair).toBe(1)
      expect(byName.get(clean.name)?.falsePositives, pair).toBeGreaterThan(0)
    }
    const pairs = scorePairs(cases, scores)
    expect(pairs.some((p) => p.resolved)).toBe(false)
    expect(pairs.every((p) => p.regressionOk && !p.cleanOk)).toBe(true)
  }, 60_000)

  it('lets tool-based verification remove the diff-only false positives', async () => {
    const { scores } = await runAll(makeStandin({ investigator: 'diff-only', verifier: 'tools' }))
    for (const s of scores) {
      expect(s.ok, formatScores(scores)).toBe(true)
    }
    // The clean halves did reach the verifier and were rejected there.
    for (const s of scores.filter((x) => x.kind === 'clean')) {
      expect(s.rejected, s.name).toBeGreaterThan(0)
    }
  }, 60_000)

  it('keeps claims on a regression whose unchanged caller was repaired out of the way', async () => {
    // Swap the surrounding code: each regression change reviewed against its clean surroundings is
    // silent, and each clean change reviewed against regression surroundings is flagged.
    const swapped = pairsOf(cases).flatMap(({ regression, clean }) => [
      { ...regression, name: `${regression.pair}/swapped-a`, base: clean.base, expected: [] },
      {
        ...clean,
        name: `${clean.pair}/swapped-b`,
        base: regression.base,
        expected: regression.expected,
      },
    ])
    const { scores } = await runAll(heuristicModel, swapped)
    for (const s of scores) {
      expect(s.ok, formatScores(scores)).toBe(true)
    }
  }, 60_000)
})

describe('scripted pipeline scenarios (no quality information)', () => {
  it.each(scenarios.map((s) => [s.name, s] as const))(
    '%s',
    async (_name, scenario) => {
      const score = await runScenario(scenario)
      expect(score).toMatchObject(scenario.expect)
      if (scenario.name === 'provider-failure') {
        expect(score.error).toBeTruthy()
      }
    },
    60_000,
  )

  it('distinguishes two failures in one hunk using only unchanged callers', async () => {
    // Same diff four times. Each caller independently handles or exposes its failure.
    const path = 'src/catalog.ts'
    const before = `export function findItem(key: string) {
  if (!key) return { name: 'guest' }
  return { name: key }
}
export function currency(code: string) {
  if (code) return code
  return 'EUR'
}
`
    const after = before
      .replace("return { name: 'guest' }", 'return null')
      .replace("return 'EUR'", "throw Error('currency')")
    const list: Array<EvalCase> = [0, 1, 2, 3].map((mask) => ({
      name: `callers-${mask}`,
      pair: 'callers',
      kind: mask ? 'regression' : 'clean',
      bugClass: 'combined',
      title: 'Update catalog lookups',
      change: { [path]: after },
      base: {
        [path]: before,
        'src/item.ts': `import { findItem } from './catalog'\nconst item=findItem('')\nexport const label = ${mask & 1 ? 'item.name' : "item?.name ?? 'guest'"}\n`,
        'src/money.ts': `import { currency } from './catalog'\nexport function unit(){ ${mask & 2 ? "return currency('')" : "try { return currency('') } catch { return 'EUR' }"} }\n`,
      },
      expected: [
        ...(mask & 1 ? [{ path, line: lineOf(after, 'return null') }] : []),
        ...(mask & 2 ? [{ path, line: lineOf(after, 'throw Error') }] : []),
      ],
    }))
    const { scores } = await runAll(heuristicModel, list)
    expect(
      scores.map((s) => s.found),
      formatScores(scores),
    ).toEqual([0, 1, 1, 2])
    expect(
      scores.every((s) => s.ok && s.duplicates === 0),
      formatScores(scores),
    ).toBe(true)
  })

  it('only references cases that exist and never runs live', () => {
    for (const s of scenarios) {
      expect(cases.map((c) => c.name)).toContain(s.caseName)
    }
    expect(readFileSync(join(here, 'scenarios.ts'), 'utf8')).not.toMatch(/ROOK_MODEL|process\.env/)
  })
})

describe('scoring', () => {
  const [regression, clean] = [cases[0], cases[1]]
  if (!regression || !clean) {
    throw new Error('missing cases')
  }

  it('counts found, missed, false positives, invalid anchors, duplicates and completeness', () => {
    const hit = finding('src/users.ts', 10)
    expect(scoreResult(regression, result({ findings: [hit] }), 1)).toMatchObject({
      ok: true,
      found: 1,
      missed: 0,
      falsePositives: 0,
    })
    expect(scoreResult(regression, result({}), 1)).toMatchObject({ ok: false, missed: 1 })
    expect(scoreResult(clean, result({ findings: [hit] }), 1)).toMatchObject({
      ok: false,
      falsePositives: 1,
    })
    expect(
      scoreResult(regression, result({ findings: [finding('src/users.ts', 9), hit] }), 1),
    ).toMatchObject({ ok: false, found: 1, falsePositives: 1 })
    expect(
      scoreResult(
        regression,
        result({
          findings: [hit],
          rejected: [
            {
              title: 'a',
              reason:
                'Set aside because it points at src/users.ts:2, which is not an added line in the diff',
            },
            { title: 'b', reason: 'Duplicate of another candidate' },
            { title: 'c', reason: 'Rejected by verification: guarded' },
          ],
        }),
        1,
      ),
    ).toMatchObject({ ok: true, invalidAnchors: 1, duplicates: 1, rejected: 3 })
    expect(scoreResult(clean, result({ complete: false }), 1)).toMatchObject({
      ok: false,
      complete: false,
    })
  })

  it('matches on path as well as line', () => {
    expect(
      scoreResult(regression, result({ findings: [finding('src/other.ts', 10)] }), 1),
    ).toMatchObject({ found: 0, falsePositives: 1 })
  })

  it('resolves a pair only when both halves pass', () => {
    const pairs = scorePairs([regression, clean], [score(regression, true), score(clean, false)])
    expect(pairs).toMatchObject([
      { pair: 'null-lookup', regressionOk: true, cleanOk: false, resolved: false },
    ])
    expect(formatPairs(pairs)).toContain('pairs resolved: 0/1')
    expect(scorePairs([regression, clean], [score(regression, true)])).toEqual([])
  })
})

describe('stand-in parsing', () => {
  it('reads the numbered diff and keeps the original null-return helpers working', () => {
    const inventory = [
      '### File 1: src/users.ts (modified)',
      '@@ -7,5 +7,5 @@',
      '    8 + export function findUser(id: string): User | null {',
      '    9   const user = users.get(id)',
      '   10 +   if (!user) return null',
      '      -   if (!user) throw new Error(`unknown`)',
    ].join('\n')
    const [file] = parseInventory(inventory)
    expect(file?.path).toBe('src/users.ts')
    expect(file?.lines.map((l) => l.kind)).toEqual(['add', 'context', 'add', 'del'])
    expect(nullReturns(inventory)).toEqual([{ path: 'src/users.ts', line: 10, fn: 'findUser' }])
    const window = new Map([
      [4, 'const user = findUser(id)'],
      [5, 'return user.name'],
    ])
    expect(unguarded(window, 4, 'findUser')).toBe(true)
    expect(unguarded(new Map([...window, [5, 'return user?.name']]), 4, 'findUser')).toBe(false)
  })

  it('splits call arguments without breaking on nested commas or strings', () => {
    expect(callArguments("foo(a, bar(b, c), 'x,y', [1, 2])", 'foo')).toEqual([
      'a',
      'bar(b, c)',
      "'x,y'",
      '[1, 2]',
    ])
    expect(callArguments('const x = notfoo(1)', 'foo')).toBeUndefined()
    expect(splitTopLevel('a: Map<string, X>, b', true)).toEqual(['a: Map<string, X>', 'b'])
  })
})
