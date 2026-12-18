// Public pull requests where CodeRabbit left inline comments that the author then addressed.
// The answer key holds only defects, paraphrased. Nothing here is ever sent to the reviewer.
import data from './cases.json' with { type: 'json' }

export const categories = [
  'logic',
  'error-handling',
  'concurrency',
  'resource',
  'security',
  'data-integrity',
  'crash',
  'build',
] as const
export type Category = (typeof categories)[number]

export interface AnswerItem {
  /** GitHub review comment id. */
  id: string
  path: string
  /** Lines at the pinned head, inclusive. */
  start: number
  end: number
  category: Category
  /** A short paraphrase in our own words, not the comment text. */
  issue: string
  link: string
}

export interface ExcludedItem {
  id: string
  path: string
  line: number
  /** Why this addressed comment is not a defect for scoring. */
  reason: string
  link: string
}

/** Context only, never scored: CodeRabbit comments at the same head that were not addressed. */
export interface Unaddressed {
  path: string
  line: number
  severity: string
  link: string
}

export interface BenchmarkCase {
  id: string
  repo: string
  pr: number
  title: string
  language: string
  license: string
  /** Merge base of the reviewed head and its target branch. */
  base: string
  /** The commit CodeRabbit reviewed when it made the answer-key comments. */
  head: string
  changedFiles: number
  additions: number
  deletions: number
  heldOut: boolean
  /**
   * Added after the first run as a second, unseen held-out set. Always held out and outside the
   * seeded split of the original cases.
   */
  fresh?: boolean
  answers: Array<AnswerItem>
  excluded: Array<ExcludedItem>
  unaddressed: Array<Unaddressed>
}

/** Recorded before any live run. Changing it changes the split. */
export const SPLIT_SEED = 20_261_217
export const HELD_OUT_COUNT = 8
/**
 * Seed of the shuffle that picked the fresh held-out cases from the original search results, with
 * the original selection rules, one case per language and a sixth from any language. Recorded
 * before any review of them ran.
 */
export const FRESH_SEED = 20_261_218

/** Mulberry32: a small deterministic generator, so the split is reproducible from the seed. */
export const seeded = (seed: number) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d_2b_79_f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

/** Held-out ids: a seeded Fisher-Yates shuffle of the ids in sorted order, first `count` taken. */
export const splitIds = (ids: ReadonlyArray<string>, seed: number, count: number) => {
  const order = [...ids].sort()
  const next = seeded(seed)
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1))
    ;[order[i], order[j]] = [order[j], order[i]]
  }
  return new Set(order.slice(0, count))
}

const hex = /^[0-9a-f]{40}$/

/** Structural checks; returns problems rather than throwing so tests can list them all. */
export const problems = (cases: ReadonlyArray<BenchmarkCase>) => {
  const out: Array<string> = []
  const ids = new Set<string>()
  const held = splitIds(
    cases.filter((c) => !c.fresh).map((c) => c.id),
    SPLIT_SEED,
    HELD_OUT_COUNT,
  )
  for (const c of cases) {
    if (ids.has(c.id)) {
      out.push(`${c.id}: duplicate id`)
    }
    ids.add(c.id)
    if (!hex.test(c.base) || !hex.test(c.head)) {
      out.push(`${c.id}: commits must be full ids`)
    }
    if (c.fresh ? !c.heldOut : c.heldOut !== held.has(c.id)) {
      out.push(`${c.id}: split differs from the seeded split`)
    }
    if (!c.answers.length) {
      out.push(`${c.id}: no answer-key items`)
    }
    for (const a of c.answers) {
      if (!categories.includes(a.category)) {
        out.push(`${c.id}/${a.id}: unknown category`)
      }
      if (a.start < 1 || a.end < a.start) {
        out.push(`${c.id}/${a.id}: bad line range`)
      }
      if (a.issue.length > 160 || !a.link.startsWith(`https://github.com/${c.repo}/pull/`)) {
        out.push(`${c.id}/${a.id}: paraphrase too long or bad link`)
      }
    }
    for (const e of c.excluded) {
      if (!e.reason || e.reason.length > 100) {
        out.push(`${c.id}/${e.id}: exclusion needs a short reason`)
      }
    }
  }
  return out
}

const isDataset = (value: unknown): value is { cases: Array<BenchmarkCase> } =>
  typeof value === 'object' && value !== null && 'cases' in value && Array.isArray(value.cases)

if (!isDataset(data)) {
  throw new Error('cases.json has no case list')
}
/** Validated by `problems` in the tests and before every run. */
export const dataset: ReadonlyArray<BenchmarkCase> = data.cases
