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
    description: 'Queue one possible issue for independent verification. Never posts to GitHub.',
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
  constructor(private readonly files: ReadonlyArray<FileDiff> = []) {}
  /** Invalid reports remain in the private rejection list but cannot keep a stalled read alive. */
  recorded = 0
  readonly candidates: Array<Candidate> = []
  readonly finishes: Array<FinishReview> = []
  readonly layer = ReportingTools.toLayer({
    reportFinding: (raw) =>
      Effect.sync(() => {
        const c = boundCandidate(raw)
        if (this.candidates.some((prior) => isDeepStrictEqual(prior, c))) {
          return 'Already recorded.'
        }
        this.candidates.push(c)
        const problem = reportProblem(this.files, normalize(c.path), c)
        if (problem) {
          return `Not queued. Report again with ${problem.hint} if the evidence supports it.`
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

/**
 * Per-conversation tool state: an absolute ceiling on the run's tool calls (never above the hard
 * budget), calls refused at that ceiling, and results already returned in this conversation.
 */
export interface ToolScope {
  ceiling: number
  refused: number
  /** Calls whose full result is still in the conversation; cleared when history is compacted. */
  seen: Set<string>
  /** Rows seen in this conversation, even after history compaction. */
  evidence: Map<string, Set<number>>
  /** Calls that returned new, readable evidence. */
  fresh: number
  /** Calls that repeated an earlier one whose result is still above. */
  repeats: number
  /** Calls whose target could not be read: excluded, missing or failed. */
  unavailable: number
  /** Compact descriptions of calls that returned code, oldest first, bounded. */
  reads: Array<string>
  /** Head lines this conversation was actually shown, by path. Evidence for a verified fix. */
  shown: Array<{ path: string; from: number; to: number }>
}

/** Longest list of earlier reads kept for a later conversation. */
export const MAX_READ_LOG = 24
const MAX_SHOWN = 64

export const makeToolScope = (ceiling: number): ToolScope => ({
  ceiling,
  refused: 0,
  seen: new Set(),
  evidence: new Map(),
  fresh: 0,
  repeats: 0,
  unavailable: 0,
  reads: [],
  shown: [],
})

/** Reader answers that carry no evidence: the target is excluded, missing or unreadable. */
const UNAVAILABLE = /^(Not available:|Not found:|Tool failed:|Invalid )/

/** Handlers bound to one snapshot and run budget. Tool output is capped by the reader. */
export const reviewToolsLayer = (
  reader: Reader,
  run: RunState,
  phase: 'investigating' | 'verifying',
  scope: ToolScope = makeToolScope(run.budget.maxToolCalls),
) => {
  const guard = <A extends { path?: string }>(
    tool: string,
    params: A,
    message: string,
    rev: Revision | undefined,
    body: (observe: ReadObserver) => Effect.Effect<string, unknown>,
    args: unknown = params,
    describe = message,
  ) =>
    Effect.gen(function* () {
      // An identical call whose full result is still above costs a request's worth of context
      // again for nothing; point back to it instead of charging the tool budget.
      const key = `${tool}\0${JSON.stringify(args)}`
      if (scope.seen.has(key)) {
        scope.repeats++
        return 'Same call as earlier in this conversation; its full result is above. Use it instead of repeating the call.'
      }
      if (run.toolCalls >= Math.min(scope.ceiling, run.budget.maxToolCalls)) {
        scope.refused++
        return 'Tool budget exhausted. Do not call more tools; give your final answer now.'
      }
      run.toolCalls++
      scope.seen.add(key)
      run.progress({
        phase,
        message,
        tool,
        ...(params.path ? { path: reader.normalize(params.path) } : null),
      })
      // A different query or range is not necessarily new evidence. Distinguish
      // search snippets from full lines, and never infer fix evidence from either
      // a search or a base-side read.
      let fresh = false
      const rows: ReadObserver['rows'] = (path, from, to) => {
        const key = `${tool}:${rev}:${path}`
        const seen = scope.evidence.get(key) ?? new Set<number>()
        const before = seen.size
        for (let i = from; i <= to; i++) {
          seen.add(i)
        }
        scope.evidence.set(key, seen)
        fresh ||= seen.size > before
        if (tool === 'readFile' && rev === 'head' && scope.shown.length < MAX_SHOWN) {
          scope.shown.push({ path, from, to })
        }
      }
      const out = yield* body({
        rows,
        incomplete: () => {
          scope.unavailable++
        },
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed(
            `Tool failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
          ),
        ),
      )
      if (UNAVAILABLE.test(out)) {
        scope.unavailable++
      } else if (fresh) {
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
      const range =
        p.startLine !== undefined || p.endLine !== undefined
          ? `:${p.startLine ?? 1}${p.endLine !== undefined ? `-${p.endLine}` : ''}`
          : ''
      return guard(
        'readFile',
        p,
        `Read ${reader.normalize(p.path)}`,
        rev,
        (observe) =>
          rev
            ? reader.readFile(rev, p.path, p.startLine, p.endLine, observe)
            : Effect.succeed('Invalid revision; use head or base.'),
        p,
        `read ${reader.normalize(p.path)}${range}${rev === 'base' ? '@base' : ''}`,
      )
    },
    searchCode: (p) => {
      const rev = revisionOf(p.revision)
      return guard(
        'searchCode',
        {},
        `Search for ${JSON.stringify(p.literal.slice(0, 60))}`,
        rev,
        (observe) =>
          rev
            ? reader.search(p.literal, p.glob, rev, observe)
            : Effect.succeed('Invalid revision; use head or base.'),
        p,
      )
    },
    findFiles: (p) => {
      const rev = revisionOf(p.revision)
      return guard(
        'findFiles',
        {},
        `Find files ${p.glob.slice(0, 80)}`,
        rev,
        (observe) =>
          rev
            ? reader.findFiles(p.glob, rev, observe)
            : Effect.succeed('Invalid revision; use head or base.'),
        p,
      )
    },
    getDiff: (p) =>
      guard('getDiff', p, `Diff ${reader.normalize(p.path)}`, 'head', (observe) =>
        Effect.succeed(reader.getDiff(p.path, p.fromRow, observe)),
      ),
  })
}
