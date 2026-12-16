import type { Review } from '@rook/core'
import { formatCount, plural } from './format'
import { isActive } from './review'

/**
 * Only a settled incomplete pass that the server marked continuable may start another. Older
 * incomplete runs carry no series and get the normal re-run instead.
 */
export function canContinue(review: Pick<Review, 'phase' | 'series'>): boolean {
  return review.phase === 'incomplete' && review.series?.canContinue === true
}

/**
 * Whole-series numbers, kept apart from the per-pass result. Everything here is a count the
 * server reported; nothing is derived into a percentage.
 */
export interface SeriesModel {
  pass: number
  files: string
  remaining: number
  lines: string
  priorFindings: number
  priorLabel: string
}

export function seriesModel(review: Pick<Review, 'series'>): SeriesModel | undefined {
  const s = review.series
  if (!s) {
    return undefined
  }
  return {
    pass: s.pass,
    files: `${formatCount(s.completedFiles)} of ${formatCount(s.totalFiles)}`,
    remaining: Math.max(0, s.totalFiles - s.completedFiles),
    lines: formatCount(s.reviewedLines),
    priorFindings: s.priorFindings,
    priorLabel: plural(s.priorFindings, 'finding'),
  }
}

/**
 * A pass with no findings of its own is only "clean" when no earlier pass reported any either.
 * Otherwise the empty list describes this pass, not the series.
 */
export function hasEarlierFindings(review: Pick<Review, 'series'>): boolean {
  return (review.series?.priorFindings ?? 0) > 0
}

/**
 * The server's snapshot carries only the latest reviews. Anything older than that may still
 * exist; it is just not loaded here, so history built from a snapshot says "may", never "none".
 */
export const SNAPSHOT_LIMIT = 200

/** Every run the snapshot holds for one pull request, newest first. */
export interface ReviewGroup {
  /** The run the inbox row stands for: the newest active run, else the newest run. */
  latest: Review
  /** All records of the pull request, newest first. Includes `latest`. */
  records: Array<Review>
}

const time = (iso: string) => {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? 0 : t
}

/** Retries, new pushes, continuations and failures of one pull request share this key. */
export const pullRequestKey = (r: Pick<Review, 'repo' | 'pr' | 'repositoryId'>) =>
  `${r.repositoryId ?? r.repo}#${r.pr.number}`

/**
 * Newest first. Creation time decides; a continuation shares its parent's revision, so the later
 * pass wins a tie, then the last update. The sort is stable, so the snapshot's order settles the
 * rest.
 */
export const newestFirst = (a: Review, b: Review) =>
  time(b.createdAt) - time(a.createdAt) ||
  (b.series?.pass ?? 0) - (a.series?.pass ?? 0) ||
  time(b.updatedAt) - time(a.updatedAt)

/** Sorted records of one pull request, plus the one a list row should open. */
function toGroup(records: Array<Review>): ReviewGroup {
  const sorted = [...records].sort(newestFirst)
  // A run still in flight stays on the row even if a newer run was filed after it.
  const latest = sorted.find((r) => isActive(r.phase)) ?? sorted[0]
  if (!latest) {
    throw new Error('A review group needs at least one record')
  }
  return { latest, records: sorted }
}

export interface Inbox {
  /** One review per repository and pull request, in the snapshot's order. */
  rows: Array<Review>
  /** The group behind a row, by the row review's id. */
  groups: ReadonlyMap<string, ReviewGroup>
  /** The row id that any run of any pull request belongs to, by that run's id. */
  rowIdOf: ReadonlyMap<string, string>
  /** The row id of a pull request, by `pullRequestKey`. Finds the row of a run the snapshot lacks. */
  rowIdOfPullRequest: ReadonlyMap<string, string>
}

/**
 * One inbox row per repository and pull request. Retries, new pushes, continuations and failed
 * attempts are records of the same row, never rows of their own; the review history lists them.
 * Rows keep the order of the snapshot, using the position of the run each row opens.
 */
export function buildInbox(reviews: ReadonlyArray<Review>): Inbox {
  const byKey = new Map<string, Array<Review>>()
  for (const review of reviews) {
    const key = pullRequestKey(review)
    const records = byKey.get(key)
    if (records) {
      records.push(review)
    } else {
      byKey.set(key, [review])
    }
  }
  const groups = new Map<string, ReviewGroup>()
  const rowIdOf = new Map<string, string>()
  const rowIdOfPullRequest = new Map<string, string>()
  for (const [key, records] of byKey) {
    const group = toGroup(records)
    groups.set(group.latest.id, group)
    rowIdOfPullRequest.set(key, group.latest.id)
    for (const record of group.records) {
      rowIdOf.set(record.id, group.latest.id)
    }
  }
  const rows = reviews.filter((r) => groups.has(r.id))
  return { rows, groups, rowIdOf, rowIdOfPullRequest }
}

export function inboxReviews(reviews: ReadonlyArray<Review>): Array<Review> {
  return buildInbox(reviews).rows
}

export interface ReviewHistory {
  /** Newest first. Always includes the review being viewed. */
  records: Array<Review>
  /** The newest run. It is also the first record. */
  latestId: string
  /** Older runs may exist beyond what the snapshot carries. Never an assertion that they do. */
  maybeOlder: boolean
}

/**
 * The runs of the viewed review's pull request. The detail copy wins over the snapshot's, and a
 * review opened by link that the snapshot no longer carries is still listed, so the picker can
 * always show where the reader is.
 */
export function reviewHistory(
  current: Review,
  snapshot: ReadonlyArray<Review> | undefined,
): ReviewHistory {
  const key = pullRequestKey(current)
  const others = (snapshot ?? []).filter((r) => r.id !== current.id && pullRequestKey(r) === key)
  const { records } = toGroup([current, ...others])
  const loaded = new Set(records.map((r) => r.id))
  // A record pointing at an earlier pass that is not loaded has older history out of view.
  const orphaned = records.some(
    (r) => r.series?.previousId !== undefined && !loaded.has(r.series.previousId),
  )
  return {
    records,
    latestId: records[0]?.id ?? current.id,
    maybeOlder: (snapshot?.length ?? 0) >= SNAPSHOT_LIMIT || orphaned,
  }
}

/** Whether `later` continues the series of `earlier`, following loaded pass links either way. */
function continues(earlier: Review, later: Review, byId: ReadonlyMap<string, Review>): boolean {
  const reaches = (from: Review, to: string, step: (r: Review) => string | undefined) => {
    const seen = new Set<string>()
    for (let id = step(from); id !== undefined && !seen.has(id);) {
      if (id === to) {
        return true
      }
      seen.add(id)
      const next = byId.get(id)
      id = next ? step(next) : undefined
    }
    return false
  }
  return (
    reaches(later, earlier.id, (r) => r.series?.previousId) ||
    reaches(earlier, later.id, (r) => r.series?.nextId)
  )
}

/**
 * The run the pull request's inbox row now stands for, when it was filed after the viewed run.
 * A later pass of the viewed run's own series is not a newer review; the pass links cover it.
 */
export function newerRun(
  current: Review,
  snapshot: ReadonlyArray<Review> | undefined,
): Review | undefined {
  const key = pullRequestKey(current)
  const others = (snapshot ?? []).filter((r) => r.id !== current.id && pullRequestKey(r) === key)
  if (!others.length) {
    return undefined
  }
  const { latest, records } = toGroup([current, ...others])
  if (latest.id === current.id || records.indexOf(latest) > records.indexOf(current)) {
    return undefined
  }
  const byId = new Map(records.map((r) => [r.id, r]))
  return continues(current, latest, byId) ? undefined : latest
}

/** One attempt at a revision: a standalone run, or a whole series of passes. */
export interface HistoryAttempt {
  /** The newest record of the attempt: the run itself, or the series' latest loaded pass. */
  review: Review
  /** Earlier loaded passes of the same series, newest first. Empty for a standalone run. */
  passes: Array<Review>
}

/** Every loaded record that reviewed one head commit of the pull request. */
export interface HistoryRevision {
  headSha: string
  baseSha: string
  /** The newest record of the revision. */
  newest: Review
  /** Newest first. */
  attempts: Array<HistoryAttempt>
  /** How many records the revision holds, passes included. */
  count: number
}

function toRevision(group: Array<Review>): HistoryRevision {
  const [newest] = group
  if (!newest) {
    throw new Error('A revision needs at least one record')
  }
  // Passes of one series are linked by id. A link to a record that is not loaded joins nothing,
  // so a series with a gap shows as two attempts instead of hiding a pass.
  const parent = new Map(group.map((r) => [r.id, r.id]))
  const find = (id: string): string => {
    const up = parent.get(id)
    return up === undefined || up === id ? id : find(up)
  }
  const join = (a: string, b: string | undefined) => {
    if (b !== undefined && parent.has(b)) {
      parent.set(find(a), find(b))
    }
  }
  for (const r of group) {
    join(r.id, r.series?.previousId)
    join(r.id, r.series?.nextId)
  }
  // The group is newest first, so each attempt is created at its newest record and keeps its order.
  const buckets = new Map<string, Array<Review>>()
  for (const r of group) {
    const root = find(r.id)
    const bucket = buckets.get(root)
    if (bucket) {
      bucket.push(r)
    } else {
      buckets.set(root, [r])
    }
  }
  const attempts = [...buckets.values()].flatMap(([review, ...passes]) =>
    review ? [{ review, passes }] : [],
  )
  return {
    headSha: newest.pr.headSha,
    baseSha: newest.pr.baseSha,
    newest,
    attempts,
    count: group.length,
  }
}

/**
 * The records of a history grouped for scanning: one entry per head commit, newest first. Inside
 * a revision every attempt is a standalone run or a series, and a series carries its older passes.
 * Nothing is dropped: every record appears exactly once.
 */
export function historyRevisions(records: ReadonlyArray<Review>): Array<HistoryRevision> {
  const heads = new Map<string, Array<Review>>()
  for (const r of [...records].sort(newestFirst)) {
    const group = heads.get(r.pr.headSha)
    if (group) {
      group.push(r)
    } else {
      heads.set(r.pr.headSha, [r])
    }
  }
  return [...heads.values()].map(toRevision)
}

export const sameRevision = (a: Review, b: Review) =>
  a.repositoryId === b.repositoryId &&
  a.repo === b.repo &&
  a.pr.number === b.pr.number &&
  a.pr.baseSha === b.pr.baseSha &&
  a.pr.headSha === b.pr.headSha
