// An immutable, policy-filtered view of one change. Every read, search and diff the model can reach
// goes through here, so exclusions apply uniformly to both revisions, both rename names and results.
import { Effect } from 'effect'
import { minimatch } from 'minimatch'
import { CLIPPED, modeSkipReason, renderInventory, renderRows, toFileDiff } from './diff'
import { followUpFor } from './follow-up'
import type { Baseline, FollowUp } from './follow-up'
import type { FileDiff, Skipped } from './diff'
import {
  GREP_MAX_PER_FILE,
  changedFiles,
  grepLiteral,
  listTree,
  mergeBase as findMergeBase,
  patchFor,
  readBlob,
  resolveCommit,
} from './git'
import type { Change, TreeEntry } from './git'
import { readPatchPage } from './patch-page'
import { recordBinary, startPass } from './checkpoint'
import type { Pass, PendingClaim, ReviewCheckpoint } from './checkpoint'
import {
  MAX_REVIEW_LEARNINGS,
  MAX_REVIEW_LEARNING_CHARS,
  learningMatches,
  learningPathError,
  learningSpecificity,
  learningTextError,
} from '@rook/core'
import { buildPolicy, defaultBudget, exclusionReason, matches, policyFiles } from './policy'
import type { Budget, Policy, ReviewLearning } from './policy'

export type Revision = 'base' | 'head'

export interface Snapshot {
  followUp?: FollowUp
  pass?: Pass
  cwd: string
  /** Trusted target tip the policy was loaded from. */
  baseTip: string
  /** Merge base: the "before" side of the reviewed change. */
  mergeBase: string
  head: string
  policy: Policy
  files: Array<FileDiff>
  skipped: Array<Skipped>
  /** Only accepted patches, in Git format for the UI and publication anchor checks. */
  unifiedDiff: string
  inventory: string
  /** Lines describing the effective policy, for the run context. */
  policyLines: Array<string>
  /** Learnings that apply to this run's files and fit, most specific first. */
  learnings?: Array<ReviewLearning>
}

/**
 * The learnings a run sends: only those whose scope matches an accepted file, path specific before
 * repository wide, more literal path parts first, then by ID, while they fit the cap.
 */
export const admitLearnings = (
  learnings: ReadonlyArray<ReviewLearning>,
  paths: ReadonlyArray<string>,
): { admitted: Array<ReviewLearning>; omitted: number } => {
  const matching = learnings
    .filter((l) => paths.some((p) => learningMatches(l.path, p)))
    .sort(
      (a, b) =>
        learningSpecificity(b.path) - learningSpecificity(a.path) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
  const admitted: Array<ReviewLearning> = []
  let size = 0
  for (const l of matching) {
    const cost = l.text.length + (l.path?.length ?? 0) + 24
    if (admitted.length >= MAX_REVIEW_LEARNINGS || size + cost > MAX_REVIEW_LEARNING_CHARS) {
      continue
    }
    admitted.push(l)
    size += cost
  }
  return { admitted, omitted: matching.length - admitted.length }
}

const MAX_POLICY_FILE = 64_000
const MAX_GUIDANCE_FILES = 40
const MAX_READ_BLOB = 1024 * 1024
const MAX_READ_LINES = 300
const MAX_TOOL_OUTPUT = 16_000
export const MAX_TOOL_LINE = 400
const MAX_SEARCH_LINE = 200
const MAX_SEARCH_HITS = 60
const MAX_DIFF_OUTPUT = 16_000

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}${CLIPPED}` : text

/** Model-supplied paths are looked up in the tree as-is after trimming ./ and leading slashes. */
export const normalize = (raw: string) => raw.trim().replace(/^\.\//, '').replace(/^\/+/, '')

const isRegular = (mode: string) => mode === '100644' || mode === '100755'

const readText = (cwd: string, oid: string, max: number) =>
  readBlob(cwd, oid, max).pipe(Effect.map((o) => o.stdout.toString('utf8')))

/** Load the effective policy from a trusted commit. */
export const loadPolicy = (
  cwd: string,
  commit: string,
  budget: Budget = defaultBudget,
  pathFilters: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const tree = yield* listTree(cwd, commit)
    const regular = tree.filter((e) => e.type === 'blob' && isRegular(e.mode))
    const wanted = policyFiles(regular.map((e) => e.path))
    // Guidance files inside built-in exclusions (vendored code, secrets) are never read.
    const prelim = buildPolicy(new Map(), budget, pathFilters)
    const configFirst = wanted.filter((p) => !p.endsWith('.md'))
    const guidance = wanted
      .filter((p) => p.endsWith('.md') && exclusionReason(prelim, p) === undefined)
      .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
    const truncatedGuidance = guidance.length > MAX_GUIDANCE_FILES
    const files = new Map<string, string>()
    const byPath = new Map(regular.map((e) => [e.path, e]))
    for (const path of [...configFirst, ...guidance.slice(0, MAX_GUIDANCE_FILES)]) {
      const entry = byPath.get(path)
      if (!entry) {
        continue
      }
      if ((entry.size ?? 0) > MAX_POLICY_FILE && !path.endsWith('.md')) {
        files.set(path, '\0') // forces a parse error: oversized config is not silently ignored
        continue
      }
      files.set(path, yield* readText(cwd, entry.oid, MAX_POLICY_FILE))
    }
    const policy = buildPolicy(files, budget, pathFilters)
    if (truncatedGuidance) {
      policy.warnings.push(
        `only the ${MAX_GUIDANCE_FILES} shallowest instruction files were loaded`,
      )
    }
    return policy
  })

export interface PrepareInput {
  baseline?: Baseline
  cwd: string
  base: string
  head: string
  budget?: Budget
  pathFilters?: ReadonlyArray<string>
  /** Enabled learnings from the server. They guide the model, never access or coverage. */
  learnings?: ReadonlyArray<ReviewLearning>
  continuation?: { profile: string; resume?: ReviewCheckpoint }
}

/** Resolve revisions, load trusted policy, and build the filtered, numbered change inventory. */
export const prepare = (input: PrepareInput) =>
  Effect.gen(function* () {
    const { cwd } = input
    const baseTip = yield* resolveCommit(cwd, input.base)
    const head = yield* resolveCommit(cwd, input.head)
    const mergeBase = yield* findMergeBase(cwd, baseTip, head)
    const policy = yield* loadPolicy(cwd, baseTip, input.budget, input.pathFilters)
    // Learnings join the policy fingerprint, so changed guidance never reuses earlier results.
    // Without any, the fingerprint keeps its earlier bytes.
    const learnings = (input.learnings ?? [])
      .filter(
        (l) =>
          typeof l.id === 'string' &&
          !learningTextError(l.text) &&
          (l.path === null || !learningPathError(l.path)),
      )
      .map((l) => ({ id: l.id, text: l.text.trim(), path: l.path }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    if (learnings.length > 0) {
      policy.learnings = learnings
    }
    const changes = yield* changedFiles(cwd, mergeBase, head)
    const files: Array<FileDiff> = []
    const patches: Array<string> = []
    const skipped: Array<Skipped> = []
    // Check both sides of every rename before selecting a page. Otherwise a
    // later, deferred rename could let the model read a previously excluded file.
    const eligible: Array<Change> = []
    for (const change of changes) {
      const names = change.oldPath ? [change.oldPath, change.path] : [change.path]
      const excluded = names.map((n) => exclusionReason(policy, n)).find((r) => r !== undefined)
      if (excluded) {
        skipped.push({ path: change.path, reason: `excluded: ${excluded}`, incomplete: false })
        // Content that moved from or to an excluded name stays excluded under both names, for every
        // later read and search too.
        if (names.length > 1) {
          for (const name of names) {
            if (exclusionReason(policy, name) === undefined) {
              policy.exclusions.push({
                pattern: minimatch.escape(name),
                source: 'rename',
                reason: 'renamed from or to an excluded path',
                enforced: true,
                nocase: false,
              })
            }
          }
        }
        continue
      }
      const modeReason = modeSkipReason(change)
      if (modeReason) {
        skipped.push({ path: change.path, reason: modeReason, incomplete: false })
        continue
      }
      eligible.push(change)
    }
    const continuation = input.continuation
    const pass = continuation
      ? yield* Effect.try({
          try: () =>
            startPass(
              eligible,
              policy,
              [baseTip, mergeBase, head, continuation.profile],
              continuation.resume,
            ),
          catch: (cause) => (cause instanceof Error ? cause : new Error('Invalid continuation')),
        })
      : undefined
    let total = 0
    // Once the page fills up, defer the tail without asking Git for every
    // remaining patch. A new, explicitly requested pass has its own limits.
    let full = false
    const followUp =
      input.baseline && !continuation?.resume
        ? yield* followUpFor(cwd, head, mergeBase, input.baseline, eligible, policy)
        : undefined
    // Reorder only the worklist, never the manifest that owns cursor indexes.
    const order = Array.from(eligible.keys())
    if (followUp?.touched.size) {
      const rank = (i: number) =>
        followUp.recheck.has(eligible[i].path) ? 0 : followUp.touched.has(eligible[i].path) ? 1 : 2
      order.sort((a, b) => rank(a) - rank(b))
    }
    for (const [position, index] of order.entries()) {
      const change = eligible[index]
      const offset = pass?.offsets.get(index) ?? 0
      if (offset < 0) {
        continue
      }
      const atFileLimit = files.length >= policy.budget.maxFiles
      if (atFileLimit || full) {
        const reason = atFileLimit
          ? `the limit of ${policy.budget.maxFiles} files per review was reached`
          : `the total diff limit of ${policy.budget.maxDiffBytes} bytes was reached`
        if (pass) {
          // Record one boundary rather than copying the entire untouched tail
          // into every pass, snapshot, and model prompt on a very large change.
          let remaining = 0
          for (let n = position; n < order.length; n++) {
            if ((pass.offsets.get(order[n]) ?? 0) >= 0) {
              remaining++
            }
          }
          skipped.push({
            path: change.path,
            reason: `${reason}, so ${remaining === 1 ? 'this file waits' : `this file and ${remaining - 1} more wait`} for the next pass`,
            incomplete: true,
          })
          break
        }
        skipped.push({ path: change.path, reason, incomplete: true })
        continue
      }
      const names = change.oldPath ? [change.oldPath, change.path] : [change.path]
      if (files.length >= policy.budget.maxFiles) {
        skipped.push({
          path: change.path,
          reason: `the limit of ${policy.budget.maxFiles} files per review was reached`,
          incomplete: true,
        })
        continue
      }
      const limit = Math.min(policy.budget.maxFileDiffBytes, policy.budget.maxDiffBytes)
      let patch: string
      if (pass) {
        const page = yield* readPatchPage(cwd, mergeBase, head, names, offset, limit)
        if (page.blocked) {
          skipped.push({ path: change.path, reason: page.blocked, incomplete: true })
          continue
        }
        patch = page.patch
        if (page.more) {
          pass.more.add(change.path)
        }
      } else {
        const out = yield* patchFor(cwd, mergeBase, head, names, limit + 1)
        if (out.truncated || out.stdout.length > limit) {
          skipped.push({
            path: change.path,
            reason: `its diff is larger than the ${limit}-byte limit`,
            incomplete: true,
          })
          continue
        }
        patch = out.stdout.toString('utf8')
      }
      const diff = toFileDiff(change, patch)
      if ('binary' in diff) {
        if (pass) {
          recordBinary(pass, index)
        }
        skipped.push({ path: change.path, reason: 'binary file', incomplete: false })
        continue
      }
      if (total + diff.bytes > policy.budget.maxDiffBytes) {
        full = Boolean(pass && files.length > 0)
        skipped.push({
          path: change.path,
          reason: `the total diff limit of ${policy.budget.maxDiffBytes} bytes was reached`,
          incomplete: true,
        })
        continue
      }
      if (pass?.more.has(change.path)) {
        skipped.push({
          path: change.path,
          reason:
            'the rest of this file’s changes wait for the next pass because of the per-file size limit',
          incomplete: true,
        })
      }
      total += diff.bytes
      files.push(diff)
      patches.push(patch)
    }
    const inventory = renderInventory(files, skipped)
    const policyLines = [
      `Policy sources: ${policy.sources.join(', ')}`,
      ...policy.settings.map((s) => `${s.key} = ${s.value} [${s.source}]`),
      ...policy.exclusions
        .filter((e) => e.source !== 'built-in')
        .map((e) => `exclude ${e.pattern} [${e.source}]`),
      ...(policy.operatorIncludes ?? []).map(
        (pattern) => `include ${pattern} [Repository settings: path_filters]`,
      ),
      ...policy.includes.map((i) => `include ${i.pattern} [${i.source}]`),
      ...policy.guidance.map((g) => `guidance: ${g.source}`),
      ...policy.warnings.map((w) => `warning: ${w}`),
      ...policy.errors.map((e) => `error: ${e}`),
    ]
    return {
      pass,
      followUp,
      cwd,
      baseTip,
      mergeBase,
      head,
      policy,
      files,
      skipped,
      inventory,
      unifiedDiff: policy.errors.length > 0 ? '' : patches.join(''),
      policyLines,
      learnings: admitLearnings(
        learnings,
        files.map((f) => f.path),
      ).admitted,
    } satisfies Snapshot
  })

/** Restore only the pending claim's original page, never the rest of the PR.
 * The manifest was rebuilt after checking both rename paths and the policy fingerprint.
 * This page is verifier context only, not a second credit for the changed lines. */
export const claimSnapshot = (snap: Snapshot, { candidate, offset }: PendingClaim) =>
  Effect.gen(function* () {
    const change = snap.pass?.manifest.find((f) => f.path === candidate.path)
    if (!change) {
      return yield* Effect.fail(new Error('Invalid review checkpoint.'))
    }
    const names = change.oldPath ? [change.oldPath, change.path] : [change.path]
    const { maxFileDiffBytes, maxDiffBytes } = snap.policy.budget
    const page = yield* readPatchPage(
      snap.cwd,
      snap.mergeBase,
      snap.head,
      names,
      offset,
      Math.min(maxFileDiffBytes, maxDiffBytes),
    )
    const file = toFileDiff(change, page.patch)
    if (page.blocked || 'binary' in file || !file.added.has(candidate.line)) {
      return yield* Effect.fail(
        new Error(
          'Cannot restore the review checkpoint within the current diff limits. Start a new review instead.',
        ),
      )
    }
    return { ...snap, files: [file, ...snap.files.filter((f) => f.path !== file.path)] }
  })

/** Rows from `from` (an index) while they fit `maxBytes`; always at least one row. */
const take = (rows: ReturnType<typeof renderRows>, from: number, maxBytes: number) => {
  const out: Array<string> = []
  let size = 0
  let next = from
  while (next < rows.length) {
    const text = rows[next]?.text ?? ''
    if (out.length > 0 && size + text.length + 1 > maxBytes) {
      break
    }
    out.push(text)
    size += text.length + 1
    next++
  }
  return { out, next }
}

// Report only visible rows, after access checks and truncation. No parsing of
// model arguments or repository text is needed to measure progress.
export interface ReadObserver {
  rows: (path: string, from: number, to: number) => void
  incomplete: () => void
}

/** Read-only operations exposed to the model. Failures are returned as text for the model, never thrown. */
export const makeReader = (snap: Snapshot) => {
  const trees = new Map<Revision, Map<string, TreeEntry>>()
  const tree = (rev: Revision) =>
    Effect.gen(function* () {
      const cached = trees.get(rev)
      if (cached) {
        return cached
      }
      const entries = yield* listTree(snap.cwd, rev === 'base' ? snap.mergeBase : snap.head)
      const map = new Map(entries.filter((e) => e.type === 'blob').map((e) => [e.path, e]))
      trees.set(rev, map)
      return map
    })
  const lineCache = new Map<string, Array<string> | string>()

  /** File lines, or a reason the file cannot be read. */
  const lines = (rev: Revision, rawPath: string) =>
    Effect.gen(function* () {
      const path = normalize(rawPath)
      const key = `${rev}:${path}`
      const cached = lineCache.get(key)
      if (cached !== undefined) {
        return cached
      }
      const result = yield* Effect.gen(function* () {
        const excluded = exclusionReason(snap.policy, path)
        if (excluded) {
          return `Not available: ${path} is excluded by policy.`
        }
        const entry = (yield* tree(rev)).get(path)
        if (!entry) {
          return `Not found: ${path} does not exist at the ${rev} revision.`
        }
        if (!isRegular(entry.mode)) {
          return `Not available: ${path} is not a regular file.`
        }
        if ((entry.size ?? 0) > MAX_READ_BLOB) {
          return `Not available: ${path} is larger than ${MAX_READ_BLOB} bytes.`
        }
        const out = yield* readBlob(snap.cwd, entry.oid, MAX_READ_BLOB)
        if (out.stdout.subarray(0, 8000).includes(0)) {
          return `Not available: ${path} is binary.`
        }
        const text = out.stdout.toString('utf8').split('\n')
        // A final newline terminates the last line; it does not start another one.
        if (text.length > 1 && text.at(-1) === '') {
          text.pop()
        }
        return text
      })
      lineCache.set(key, result)
      return result
    })

  const readFile = (
    rev: Revision,
    path: string,
    start?: number,
    end?: number,
    observe?: ReadObserver,
  ) =>
    Effect.gen(function* () {
      const content = yield* lines(rev, path)
      if (typeof content === 'string') {
        return content
      }
      const total = content.length
      const from = Math.max(1, Math.floor(start ?? 1))
      const to = Math.min(total, Math.floor(end ?? from + 199), from + MAX_READ_LINES - 1)
      if (from > total) {
        observe?.incomplete()
        return `${normalize(path)} has ${total} lines; requested range starts after the end.`
      }
      if (to < from) {
        return `Invalid range: endLine ${Math.floor(end ?? 0)} is before startLine ${from}.`
      }
      const body: Array<string> = []
      let size = 0
      let shownTo = from - 1
      for (let n = from; n <= to; n++) {
        const line = `${String(n).padStart(5)}  ${clip(content[n - 1] ?? '', MAX_TOOL_LINE)}`
        if (size + line.length > MAX_TOOL_OUTPUT) {
          break
        }
        body.push(line)
        size += line.length + 1
        shownTo = n
      }
      observe?.rows(normalize(path), from, shownTo)
      if (
        shownTo < Math.min(total, end ?? total) ||
        body.some((_, i) => content[from + i - 1].length > MAX_TOOL_LINE)
      ) {
        observe?.incomplete()
      }
      // Say where the view ends so the model reads on instead of assuming the rest is absent.
      const rest = shownTo < total ? `; lines ${shownTo + 1}-${total} not shown` : ''
      return `${normalize(path)} @ ${rev}, lines ${from}-${shownTo} of ${total}${rest}\n${body.join('\n')}`
    })

  const search = (
    literal: string,
    glob: string | undefined,
    rev: Revision,
    observe?: ReadObserver,
  ) =>
    Effect.gen(function* () {
      if (literal.length < 2 || literal.length > 200 || literal.includes('\n')) {
        return 'Invalid search: provide a single-line literal of 2-200 characters.'
      }
      const entries = yield* tree(rev)
      const { hits, truncated } = yield* grepLiteral(
        snap.cwd,
        rev === 'base' ? snap.mergeBase : snap.head,
        literal,
        2 * 1024 * 1024,
      )
      const allowed = hits.filter((h) => {
        const e = entries.get(h.path)
        return (
          e !== undefined &&
          isRegular(e.mode) &&
          exclusionReason(snap.policy, h.path) === undefined &&
          (glob === undefined || glob === '' || matches(h.path, glob))
        )
      })
      if (allowed.length === 0 && !truncated) {
        return `No matches for ${JSON.stringify(literal)} at ${rev}.`
      }
      const shown = allowed.slice(0, MAX_SEARCH_HITS)
      for (const hit of shown) {
        observe?.rows(hit.path, hit.line, hit.line)
      }
      const out = shown.map((h) => `${h.path}:${h.line}: ${clip(h.text.trim(), MAX_SEARCH_LINE)}`)
      const perFile = new Map<string, number>()
      for (const h of allowed) {
        perFile.set(h.path, (perFile.get(h.path) ?? 0) + 1)
      }
      const capped = [...perFile].flatMap(([p, n]) => (n >= GREP_MAX_PER_FILE ? [p] : []))
      if (
        truncated ||
        allowed.length > shown.length ||
        capped.length ||
        shown.some((h) => h.text.trim().length > MAX_SEARCH_LINE)
      ) {
        observe?.incomplete()
      }
      if (allowed.length > shown.length || truncated) {
        out.push(
          '... incomplete: more matches exist than are listed; narrow the search with a glob or a longer literal',
        )
      }
      if (capped.length > 0) {
        out.push(
          `... incomplete: only the first ${GREP_MAX_PER_FILE} matches per file are listed for ${capped.slice(0, 10).join(', ')}; read those files for the rest`,
        )
      }
      return out.join('\n')
    })

  const findFiles = (glob: string, rev: Revision, observe?: ReadObserver) =>
    Effect.gen(function* () {
      if (!glob.trim()) {
        return 'Invalid glob.'
      }
      const entries = yield* tree(rev)
      const found = [...entries.values()].flatMap((e) =>
        isRegular(e.mode) &&
        matches(e.path, glob) &&
        exclusionReason(snap.policy, e.path) === undefined
          ? [e.path]
          : [],
      )
      if (found.length === 0) {
        return `No files match ${glob} at ${rev}.`
      }
      const shown = found.slice(0, 200)
      for (const path of shown) {
        observe?.rows(path, 0, 0)
      }
      if (found.length > shown.length) {
        observe?.incomplete()
      }
      return [
        ...shown,
        ...(found.length > 200
          ? [`... incomplete: ${found.length - 200} more files; narrow the glob`]
          : []),
      ].join('\n')
    })

  const fileFor = (path: string) => snap.files.find((f) => f.path === path || f.oldPath === path)

  /**
   * The numbered diff of one changed file, paged so a single call stays bounded. `fromRow`
   * (1-based) continues from a row named in the previous page's continuation note.
   */
  const getDiff = (rawPath: string, fromRow?: number, observe?: ReadObserver) => {
    const path = normalize(rawPath)
    const file = fileFor(path)
    if (!file) {
      observe?.incomplete()
      const skip = snap.skipped.find((s) => s.path === path)
      if (skip) {
        return `Not available: ${path} was not included (${skip.reason}).`
      }
      return `${path} is not part of this change.`
    }
    const rows = renderRows(file)
    const from = Math.max(0, Math.floor(fromRow ?? 1) - 1)
    if (from >= rows.length) {
      observe?.incomplete()
      return `${path}: the diff has ${rows.length} rows; fromRow ${from + 1} is past the end.`
    }
    const { out, next } = take(rows, from, MAX_DIFF_OUTPUT)
    observe?.rows(file.path, from + 1, next)
    if (next < rows.length) {
      observe?.incomplete()
    }
    if (from > 0) {
      out.unshift(rows[0]?.text ?? path, `(continued from row ${from + 1} of ${rows.length})`)
    }
    if (next < rows.length) {
      out.push(
        `... incomplete: the diff continues; call getDiff with fromRow ${next + 1} for rows ${next + 1}-${rows.length}`,
      )
    }
    return out.join('\n')
  }

  /**
   * A bounded part of one file's diff centred on a head line: the hunk around it, clipped to
   * `maxBytes`. Used for verification, which reads further with tools when needed.
   */
  const diffAround = (rawPath: string, line: number, maxBytes: number) => {
    const path = normalize(rawPath)
    const file = fileFor(path)
    if (!file) {
      return getDiff(path)
    }
    const rows = renderRows(file)
    const anchor = rows.findIndex((r, i) => i > 0 && r.at >= line)
    if (anchor < 0) {
      return getDiff(path)
    }
    let start = anchor
    let size = 0
    // Walk back to the hunk header, but at most half the budget, so the anchor stays in view.
    while (start > 1 && size < maxBytes / 2 && !rows[start]?.text.startsWith('@@')) {
      start--
      size += (rows[start]?.text.length ?? 0) + 1
    }
    const { out, next } = take(rows, start, maxBytes - (rows[0]?.text.length ?? 0))
    const lines = [rows[0]?.text ?? path]
    if (start > 1 && !rows[start]?.text.startsWith('@@')) {
      lines.push('... (earlier diff lines not shown)')
    }
    lines.push(...out)
    if (next < rows.length) {
      lines.push(
        `... incomplete: more of this file's diff exists; call getDiff with fromRow ${next + 1} for more`,
      )
    }
    return lines.join('\n')
  }

  return { tree, lines, readFile, search, findFiles, getDiff, diffAround, normalize }
}

export type Reader = ReturnType<typeof makeReader>
