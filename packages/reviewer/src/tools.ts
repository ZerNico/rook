// The model's only capabilities: bounded, read-only views of two immutable revisions.
// Parameters are deliberately lenient strings so a sloppy call yields a helpful text error for the
// model instead of failing the run; every value is validated here.
import { Effect, Schema } from 'effect'
import { Tool, Toolkit } from 'effect/ai'
import type { RunState } from './run'
import type { Reader, Revision, ReadObserver } from './snapshot'
import { Candidate, FinishReview } from './prompts'
import { boundCandidate, reportProblem } from './candidates'
import type { FileDiff } from './diff'
import { normalize } from './snapshot'
import { isDeepStrictEqual } from 'node:util'
import { WireInt } from './wire'

const RevisionParam = Schema.optional(Schema.String).annotate({
  description: '"head" (after the change, default) or "base" (before the change)',
})

export const ReadFile = Tool.make('readFile', {
  description:
    'Read numbered lines of a file at the head (after) or base (before) revision. At most 300 lines per call.',
  parameters: Schema.Struct({
    path: Schema.String.annotate({ description: 'Repository-relative path' }),
    revision: RevisionParam,
    startLine: Schema.optional(WireInt).annotate({
      description: '1-based first line (default 1)',
    }),
    endLine: Schema.optional(WireInt).annotate({ description: 'Last line, inclusive' }),
  }),
  success: Schema.String,
})

export const SearchCode = Tool.make('searchCode', {
  description:
    'Case-sensitive literal (not regex) search across tracked text files. Returns path:line: text matches.',
  parameters: Schema.Struct({
    literal: Schema.String.annotate({
      description: 'Exact text to find, e.g. a function name followed by (',
    }),
    glob: Schema.optional(Schema.String).annotate({
      description: 'Optional path glob, e.g. src/**/*.ts',
    }),
    revision: RevisionParam,
  }),
  success: Schema.String,
})

export const FindFiles = Tool.make('findFiles', {
  description: 'List tracked file paths matching a glob, e.g. **/*.test.ts.',
  parameters: Schema.Struct({ glob: Schema.String, revision: RevisionParam }),
  success: Schema.String,
})

export const GetDiff = Tool.make('getDiff', {
  description:
    'Show the numbered diff of one changed file. Added lines carry their head line number. Long diffs are paged; continue with fromRow.',
  parameters: Schema.Struct({
    path: Schema.String,
    fromRow: Schema.optional(WireInt).annotate({
      description: '1-based diff row to continue from, as given by an incomplete page (default 1)',
    }),
  }),
  success: Schema.String,
})

export const ReviewTools = Toolkit.make(ReadFile, SearchCode, FindFiles, GetDiff)

// These are local response messages, not repository reads or publication actions.
// Only investigators receive the handlers, scoped to a single conversation.
export const ReportingTools = Toolkit.make(
  Tool.make('reportFinding', {
    description:
      'Queue one issue for verification. Set line to the + line that introduced it. Cite unchanged code in evidence instead. Never posts to GitHub.',
    parameters: Candidate,
    success: Schema.String,
  }),
  Tool.make('finishReview', {
    description:
      'Finish with statuses for all numbered entries, summary, notes and walkthrough. Use empty arrays where appropriate.',
    parameters: FinishReview,
    success: Schema.String,
  }),
)
export const InvestigationTools = Toolkit.merge(ReviewTools, ReportingTools)

export class Reports {
  constructor(readonly files: ReadonlyArray<FileDiff> = []) {}
  /** Invalid reports remain in the private rejection list but cannot keep a stalled read alive. */
  recorded = 0
  readonly candidates: Array<Candidate> = []
  readonly finishes: Array<FinishReview> = []
  /** Earlier failures already received their tool feedback. Only a report
   * batched with the final assessment can miss that feedback entirely. */
  readonly misplaced = new Map<number, ReadonlySet<number>>()

  /** Only the original claim on an actual addition in the same file qualifies. */
  matchesCorrection(index: number, c: Candidate) {
    const original = this.candidates[index]
    return (
      this.misplaced.get(index)?.has(c.line) &&
      c.path === original.path &&
      c.title === original.title &&
      c.trigger === original.trigger &&
      c.consequence === original.consequence
    )
  }

  readonly layer = ReportingTools.toLayer({
    reportFinding: (raw) =>
      Effect.sync(() => {
        const c = boundCandidate(raw)
        const repeated = this.candidates.some((prior) => isDeepStrictEqual(prior, c))
        if (!repeated) {
          this.candidates.push(c)
        }
        const problem = reportProblem(this.files, normalize(c.path), c)
        if (problem) {
          if (!repeated && problem.anchors) {
            this.misplaced.set(this.candidates.length - 1, problem.anchors)
          }
          return `Not queued. Report again with ${problem.hint} if the evidence supports it.`
        }
        if (repeated) {
          return 'Already recorded.'
        }
        this.recorded++
        return 'Recorded for verification. Check for independent failures before finishing.'
      }),
    finishReview: (finish) =>
      Effect.sync(() => {
        this.finishes.push(finish)
        return 'Finished.'
      }),
  })
}

const revisionOf = (value: string | undefined): Revision | undefined =>
  value === undefined || value === '' || value === 'head'
    ? 'head'
    : value === 'base'
      ? 'base'
      : undefined

type VisibleRange = { path: string; from: number; to: number }
type RangeLookup = { path: string; start: number; end?: number | undefined }
type Lookup = RangeLookup | { glob: string; literal?: string }

/**
 * Per-conversation tool state: an absolute ceiling on the run's tool calls (never above the hard
 * budget), calls refused at that ceiling, and results already returned in this conversation.
 */
export interface ToolScope {
  ceiling: number
  refused: number
  /** Calls still in this conversation. Complete reads also record the rows shown.
   * Cleared on compaction or rollback, unlike the progress counter. */
  seen: Map<string, (VisibleRange & { tool: string; rev: Revision }) | undefined>
  /** Rows seen in this conversation, even after history compaction. */
  evidence: Map<string, Set<number>>
  /** Calls that returned new, readable evidence. */
  fresh: number
  /** Calls whose target could not be read: excluded, missing or failed. */
  unavailable: number
  /** Compact descriptions of calls that returned code, oldest first, bounded. */
  reads: Array<string>
  /** Local tool results for the current verifier, not proof of delivery yet.
   * Only a head read can also establish the source of a fix. */
  outputs: Array<{
    tool: string
    result: string
    head?: VisibleRange
  }>
}

/** Longest list of earlier reads kept for a later conversation. */
export const MAX_READ_LOG = 24
const MAX_SHOWN = 64

export const makeToolScope = (ceiling: number): ToolScope => ({
  ceiling,
  refused: 0,
  seen: new Map(),
  evidence: new Map(),
  fresh: 0,
  unavailable: 0,
  reads: [],
  outputs: [],
})

/** A complete diff reaches the last row, so any later starting row within
 * that result is covered. For source reads require an explicit end. */
function alreadyShown(
  scope: ToolScope,
  tool: string,
  rev: Revision | undefined,
  args: RangeLookup,
) {
  const end = tool === 'getDiff' ? args.start : args.end
  if (end === undefined || end < args.start) {
    return false
  }
  for (const prior of scope.seen.values()) {
    if (
      prior?.tool === tool &&
      prior.rev === rev &&
      prior.path === args.path &&
      prior.from <= args.start &&
      end <= prior.to
    ) {
      return true
    }
  }
  return false
}

/** Reader answers that carry no evidence: the target is excluded, missing or unreadable. */
const UNAVAILABLE = /^(Not available:|Not found:|Tool failed:|Invalid )/

/** Handlers bound to one snapshot and run budget. Tool output is capped by the reader. */
export const reviewToolsLayer = (
  reader: Reader,
  run: RunState,
  phase: 'investigating' | 'verifying',
  scope: ToolScope = makeToolScope(run.budget.maxToolCalls),
) => {
  const guard = (
    tool: string,
    args: Lookup,
    message: string,
    rev: Revision | undefined,
    body: (observe: ReadObserver) => Effect.Effect<string, unknown>,
    describe = message,
  ) =>
    Effect.gen(function* () {
      const callKey = JSON.stringify([tool, rev, args])
      if (scope.seen.has(callKey)) {
        return 'Same call as earlier in this conversation. Use its result above.'
      }
      if ('path' in args && alreadyShown(scope, tool, rev, args)) {
        return `These rows are in the earlier ${tool} result above.`
      }
      if (run.toolCalls >= Math.min(scope.ceiling, run.budget.maxToolCalls)) {
        scope.refused++
        return 'Tool budget exhausted. Do not call more tools; give your final answer now.'
      }
      run.toolCalls++
      scope.seen.set(callKey, undefined)
      run.progress({
        phase,
        message,
        tool,
        ...('path' in args && args.path ? { path: args.path } : null),
      })
      // A different query or range is not necessarily new evidence. Distinguish
      // search snippets from full lines, and never infer fix evidence from either
      // a search or a base-side read.
      let fresh = false
      let read: VisibleRange | undefined
      let incomplete = false
      const rows: ReadObserver['rows'] = (path, from, to) => {
        const key = `${tool}:${rev}:${path}`
        const seen = scope.evidence.get(key) ?? new Set<number>()
        const before = seen.size
        for (let i = from; i <= to; i++) {
          seen.add(i)
        }
        scope.evidence.set(key, seen)
        fresh ||= seen.size > before
        if (tool === 'readFile' || tool === 'getDiff') {
          read = { path, from, to }
        }
      }
      const out = yield* body({
        rows,
        incomplete: () => {
          incomplete = true
        },
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed(
            `Tool failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
          ),
        ),
      )
      if (run.stage === 'verification' && scope.outputs.length < MAX_SHOWN) {
        scope.outputs.push({
          tool,
          result: out,
          ...(tool === 'readFile' && read && rev === 'head' ? { head: read } : null),
        })
      }
      const failed = UNAVAILABLE.test(out)
      if (failed || incomplete) {
        scope.unavailable++
      } else if (read && rev) {
        scope.seen.set(callKey, { ...read, tool, rev })
      }
      if (!failed && fresh) {
        scope.fresh++
        if (scope.reads.length < MAX_READ_LOG) {
          scope.reads.push(describe)
        }
      }
      return out
    })

  return ReviewTools.toLayer({
    readFile: (p) => {
      const rev = revisionOf(p.revision)
      const path = reader.normalize(p.path)
      const start = Math.max(1, p.startLine ?? 1)
      const end = p.endLine
      const range =
        p.startLine !== undefined || end !== undefined
          ? `:${start}${end !== undefined ? `-${end}` : ''}`
          : ''
      return guard(
        'readFile',
        { path, start, end },
        `Read ${path}`,
        rev,
        (observe) =>
          rev
            ? reader.readFile(rev, p.path, start, end, observe)
            : Effect.succeed('Invalid revision; use head or base.'),
        `read ${path}${range}${rev === 'base' ? '@base' : ''}`,
      )
    },
    searchCode: (p) => {
      const rev = revisionOf(p.revision)
      return guard(
        'searchCode',
        { literal: p.literal, glob: p.glob ?? '' },
        `Search for ${JSON.stringify(p.literal.slice(0, 60))}`,
        rev,
        (observe) =>
          rev
            ? reader.search(p.literal, p.glob, rev, observe)
            : Effect.succeed('Invalid revision; use head or base.'),
      )
    },
    findFiles: (p) => {
      const rev = revisionOf(p.revision)
      return guard(
        'findFiles',
        { glob: p.glob },
        `Find files ${p.glob.slice(0, 80)}`,
        rev,
        (observe) =>
          rev
            ? reader.findFiles(p.glob, rev, observe)
            : Effect.succeed('Invalid revision; use head or base.'),
      )
    },
    getDiff: (p) => {
      const path = reader.normalize(p.path)
      const fromRow = Math.max(1, p.fromRow ?? 1)
      return guard('getDiff', { path, start: fromRow }, `Diff ${path}`, 'head', (observe) =>
        Effect.succeed(reader.getDiff(p.path, fromRow, observe)),
      )
    },
  })
}
