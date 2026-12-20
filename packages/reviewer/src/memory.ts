// Reuse decisions belong to Rook, never the model. A baseline can save work on
// the same PR but cannot change today's access rules, findings or diff anchors.
import type { ChangeMap, Finding, FollowUp, ReviewResult } from '@rook/core'
import { Effect } from 'effect'
import { createHash } from 'node:crypto'
import { FINISHED } from './checkpoint'
import { changedLinesOf } from './assemble'
import type { FileDiff } from './diff'
import type { Baseline } from './follow-up'
import { exclusionReason } from './policy'
import { importLinks } from './relationships'
import type { ImportEdge, Relationships } from './relationships'
import type { Reader, Snapshot } from './snapshot'

/** An earlier finding. The detail fields are bounded, untrusted text for a recheck. */
export type Issue = Pick<Finding, 'path' | 'line' | 'title'> &
  Partial<Pick<Finding, 'explanation' | 'failureScenario' | 'evidence'>>
/** Private, versioned cache. No source, secrets, prompts or tool outputs. */
export interface ReviewMemory {
  version: 1
  head: string
  scope: string
  files: Array<[string, string]>
  links: Array<ImportEdge>
  reusable: boolean
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const script = /\.[cm]?[jt]sx?$/i
const MAX_FILES = 512
const MAX_SOURCE_BYTES = 4 * 1024 * 1024

/** Use the entire head of each eligible module, not only changed import lines.
 * If the bounded scan cannot account for the inputs, the graph is a hint only. */
function moduleGraph(snap: Snapshot, reader: Reader) {
  return Effect.gen(function* () {
    const modules: Array<FileDiff> = []
    let left = MAX_SOURCE_BYTES
    if (snap.files.length > MAX_FILES) {
      return undefined
    }
    for (const file of snap.files) {
      if (!script.test(file.path) || file.status === 'deleted' || file.oldPath) {
        return undefined
      }
      const lines = yield* reader.lines('head', file.path)
      if (typeof lines === 'string') {
        return undefined
      }
      const imports: Array<string> = []
      for (const line of lines) {
        left -= Buffer.byteLength(line) + 1
        if (left < 0 || /\b(?:import|require)\s*\(\s*[^\s'"]|\bdeclare\s+global\b/.test(line)) {
          return undefined
        }
        if (/\b(?:from|import|require)\b/.test(line)) {
          imports.push(line)
        }
      }
      modules.push({
        ...file,
        hunks: [{ header: '', lines: imports.map((text) => ({ kind: 'context', text })) }],
      })
    }
    // An unresolved local import may go through an unchanged re-export module
    // outside this change. Do not assume it is independent of the new push.
    let incomplete = false
    const graph = importLinks(modules, modules, [], () => {
      incomplete = true
    })
    return !incomplete && graph.edges.length < 4096 ? graph : undefined
  })
}

function mapOf(snap: Snapshot, links: Relationships): ChangeMap {
  const areas = new Map<string, number>()
  const contracts = new Map<string, number>()
  for (const file of snap.files) {
    const area = file.path.split('/').slice(0, -1).slice(0, 2).join('/') || '.'
    areas.set(area, (areas.get(area) ?? 0) + 1)
    if (
      file.hunks.some((h) =>
        h.lines.some(
          (l) =>
            l.kind !== 'context' &&
            /^\s*(?:export|interface|public|type|def|class|func|pub)\b/.test(l.text),
        ),
      )
    ) {
      contracts.set(file.path, 0)
    }
  }
  for (const [, to] of links.edges) {
    const path = links.paths[to]
    contracts.set(path, (contracts.get(path) ?? 0) + 1)
  }
  return {
    files: snap.files.length,
    links: links.edges.length,
    contracts: [...contracts]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([path]) => path),
    areas: [...areas]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([path, files]) => ({ path, files })),
  }
}

function affected(previous: ReviewMemory, current: ReviewMemory, seeds: ReadonlySet<string>) {
  const graph = new Map<string, Set<string>>()
  for (const m of [previous, current]) {
    for (const [a, b] of m.links) {
      const x = m.files[a]?.[0],
        y = m.files[b]?.[0]
      if (!x || !y) {
        return undefined
      }
      for (const [from, to] of [
        [x, y],
        [y, x],
      ]) {
        const neighbors = graph.get(from) ?? new Set<string>()
        neighbors.add(to)
        graph.set(from, neighbors)
      }
    }
  }
  const impacted = new Set(seeds)
  const before = new Map(previous.files),
    after = new Map(current.files)
  for (const [path, key] of before) {
    if (after.get(path) !== key) {
      impacted.add(path)
    }
  }
  for (const [path, key] of after) {
    if (before.get(path) !== key) {
      impacted.add(path)
    }
  }
  // Set iteration visits newly appended members too: transitive closure in both directions.
  for (const path of impacted) {
    for (const neighbor of graph.get(path) ?? []) {
      impacted.add(neighbor)
    }
  }
  return impacted
}

export interface MemoryPlan {
  map: ChangeMap
  memory?: ReviewMemory
  reused: Array<FileDiff>
  previous?: {
    id: string
    head: string
    issues: Array<Issue>
    walkthrough: ReviewResult['walkthrough']
    impacted: number
  }
}

export const planMemory = (
  snap: Snapshot,
  reader: Reader,
  profile: string,
  automatic: boolean,
  baseline?: Baseline,
) =>
  Effect.gen(function* () {
    const full = !snap.pass?.resuming && !snap.skipped.some((s) => s.incomplete)
    const graph =
      automatic && full
        ? yield* moduleGraph(snap, reader).pipe(
            Effect.timeoutOption(3000),
            Effect.map((opt) => (opt._tag === 'Some' ? opt.value : undefined)),
          )
        : undefined
    const links = graph ?? importLinks(snap.files)
    const plan: MemoryPlan = { map: mapOf(snap, links), reused: [] }
    if (!automatic || !full || snap.files.length > MAX_FILES) {
      return plan
    }
    const { exclusions, includes, operatorIncludes, guidance, settings, learnings } = snap.policy
    const scope = digest([
      snap.baseTip,
      snap.mergeBase,
      profile,
      exclusions,
      includes,
      operatorIncludes,
      guidance,
      settings,
      // Only present with learnings, so earlier memory stays valid without any.
      ...(learnings?.length ? [learnings] : []),
    ])
    const memory: ReviewMemory = {
      version: 1,
      head: snap.head,
      scope,
      files: snap.files.map((f) => [f.path, digest([f.status, f.oldPath, f.hunks])]),
      links: links.edges,
      reusable: Boolean(graph),
    }
    plan.memory = memory
    const old = baseline?.memory
    const focus = snap.followUp
    if (
      !focus ||
      !baseline?.previousId ||
      !old ||
      old.version !== 1 ||
      old.head !== focus.head ||
      old.scope !== scope ||
      !Array.isArray(old.files) ||
      old.files.length > MAX_FILES ||
      old.files.some(
        (pair) =>
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          typeof pair[0] !== 'string' ||
          typeof pair[1] !== 'string',
      ) ||
      !Array.isArray(old.links) ||
      old.links.length > 4096 ||
      old.links.some(
        (pair) =>
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          !Number.isSafeInteger(pair[0]) ||
          !Number.isSafeInteger(pair[1]),
      )
    ) {
      return plan
    }
    const previousPaths = new Set(old.files.map(([path]) => path))
    const issues = (baseline.issues ?? []).filter(
      (f) => previousPaths.has(f.path) && exclusionReason(snap.policy, f.path) === undefined,
    )
    const seeds = new Set([...focus.touched, ...issues.map((f) => f.path)])
    const impacted = affected(old, memory, seeds)
    const canReuse =
      impacted &&
      old.reusable === true &&
      memory.reusable &&
      focus.touched.size > 0 &&
      !focus.unknownChanges
    if (canReuse) {
      plan.reused = snap.files.filter((f) => !impacted.has(f.path))
    }
    plan.previous = {
      id: baseline.previousId,
      head: focus.head,
      issues,
      walkthrough: baseline.walkthrough ?? [],
      impacted: snap.files.filter((f) => !focus.touched.has(f.path) && impacted?.has(f.path))
        .length,
    }
    return plan
  })

/** Bound on each carried text field of an earlier finding. */
export const MAX_ISSUE_TEXT = 1200

const normalized = (title: string) =>
  title
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
export function compareFindings(
  snap: Snapshot,
  plan: MemoryPlan,
  findings: ReadonlyArray<Finding>,
  complete: boolean,
): { followUp: FollowUp; rechecks: ReadonlyMap<number, Issue> } | undefined {
  const previous = plan.previous
  if (!previous || !snap.followUp) {
    return undefined
  }
  const pending = new Set(previous.issues)
  const records: FollowUp['findings'] = []
  const rechecks = new Map<number, Issue>()
  for (const { path, line, title, failureScenario } of findings) {
    const sameTitle = (f: Issue) => f.path === path && normalized(f.title) === normalized(title)
    const prior = previous.issues.filter(sameTitle)
    // Preserve title matching across line moves only for a one-to-one match.
    // Never let an earlier sibling consume another failure's recheck.
    const ambiguous = prior.length > 1 || findings.filter(sameTitle).length > 1
    const matches = prior.filter(
      (f) =>
        pending.has(f) &&
        (!ambiguous || (failureScenario && f.failureScenario === failureScenario)),
    )
    const match = matches.length === 1 ? matches[0] : undefined
    if (match) {
      pending.delete(match)
    }
    records.push({ path, line, title, status: match ? 'still-present' : 'new' })
  }
  for (const issue of pending) {
    const { path, line, title, explanation, failureScenario } = issue
    rechecks.set(records.length, issue)
    const file = snap.files.find((f) => f.path === path)
    const outdated = complete && (!file || !file.added.has(line))
    records.push({
      path,
      line,
      title,
      status: outdated ? 'outdated' : 'unconfirmed',
      ...(explanation ? { explanation: explanation.slice(0, MAX_ISSUE_TEXT) } : null),
      ...(failureScenario ? { failureScenario: failureScenario.slice(0, MAX_ISSUE_TEXT) } : null),
    })
  }
  return {
    rechecks,
    followUp: {
      previousId: previous.id,
      head: previous.head,
      changedFiles: snap.followUp.touched.size,
      impactedFiles: previous.impacted,
      reusedFiles: plan.reused.length,
      findings: records,
    },
  }
}

/** Retire only identical, previously complete diffs. The manifest order stays
 * fixed, so a later private continuation can resume the same cumulative ledger. */
export function creditReused(snap: Snapshot, plan: MemoryPlan) {
  const pass = snap.pass
  if (!pass || !plan.reused.length) {
    return
  }
  const reused = new Set(plan.reused.map((f) => f.path))
  for (const [i, change] of pass.manifest.entries()) {
    if (reused.has(change.path)) {
      pass.offsets.set(i, FINISHED)
    }
  }
  pass.priorLines += changedLinesOf(plan.reused)
}
