// The model's only capabilities: bounded, read-only views of two immutable revisions.
// Parameters are deliberately lenient strings so a sloppy call yields a helpful text error for the
// model instead of failing the run; every value is validated here.
import { Effect, Schema } from 'effect'
import { Tool, Toolkit } from 'effect/ai'
import type { RunState } from './run'
import type { Reader, Revision } from './snapshot'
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
    body: () => Effect.Effect<string, unknown>,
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
      const out = yield* body().pipe(
        Effect.catch((error) =>
          Effect.succeed(
            `Tool failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
          ),
        ),
      )
      if (UNAVAILABLE.test(out)) {
        scope.unavailable++
      } else {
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
      const read = guard(
        'readFile',
        p,
        `Read ${reader.normalize(p.path)}`,
        () =>
          rev
            ? reader.readFile(rev, p.path, p.startLine, p.endLine)
            : Effect.succeed('Invalid revision; use head or base.'),
        p,
        `read ${reader.normalize(p.path)}${range}${rev === 'base' ? '@base' : ''}`,
      )
      // Remember exactly which head lines came back, from Rook's own header, not the request.
      return rev === 'head'
        ? read.pipe(
            Effect.tap((out) =>
              Effect.sync(() => {
                const path = reader.normalize(p.path)
                const header = /^(.+) @ head, lines (\d+)-(\d+) of \d+/.exec(out)
                if (header?.[1] === path && scope.shown.length < MAX_SHOWN) {
                  scope.shown.push({ path, from: Number(header[2]), to: Number(header[3]) })
                }
              }),
            ),
          )
        : read
    },
    searchCode: (p) => {
      const rev = revisionOf(p.revision)
      return guard(
        'searchCode',
        {},
        `Search for ${JSON.stringify(p.literal.slice(0, 60))}`,
        () =>
          rev
            ? reader.search(p.literal, p.glob, rev)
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
        () =>
          rev
            ? reader.findFiles(p.glob, rev)
            : Effect.succeed('Invalid revision; use head or base.'),
        p,
      )
    },
    getDiff: (p) =>
      guard('getDiff', p, `Diff ${reader.normalize(p.path)}`, () =>
        Effect.succeed(reader.getDiff(p.path, p.fromRow)),
      ),
  })
}
