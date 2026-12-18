import type { HostDriver } from './hosts'
import type { ModelLimits, Progress, ProviderCheck, ReviewLimits, ReviewResult } from '@rook/core'
import type {
  AdaptiveKey,
  AddressedProofs,
  AnswerInput,
  AnswerResult,
  ReviewCheckpoint,
  ReviewLearning,
  ReviewMemory,
  Baseline,
} from '@rook/reviewer'
import type { Effect } from 'effect'

// Mirrors the internal interfaces in CONTRACT.md. The server depends on these
// shapes, so @rook/reviewer and @rook/github can be replaced by test doubles.

/**
 * `contextWindowTokens`, `maxInputTokens` and `maxOutputTokens` are the operator's overrides for
 * this endpoint + model; `detectedLimits` is what the endpoint itself reported. Resolve with
 * `resolveModelLimits` from @rook/core; unset fields are unknown, not zero.
 */
export interface ModelConfig extends ModelLimits {
  baseUrl: string
  model: string
  apiKey?: string
  detectedLimits?: ModelLimits
}

export interface ReviewInput {
  cwd: string
  base: string
  head: string
  title?: string
  /** The current, untrusted PR description, read at run time and never stored. */
  description?: string
  model: ModelConfig
  automatic?: boolean
  /** An explicit `review` request may reuse automatic history. Never `full review`. */
  reuseBaseline?: boolean
  baseline?: Baseline
  onMemory?: (memory: ReviewMemory) => void
  /** Earlier findings this run verified as fixed, from code it read. Server only. */
  onProofs?: (proofs: AddressedProofs) => void
  onProgress?: (p: Progress) => void
  onContext?: (c: { diff: string; policy: Array<string> }) => void
  /** The learnings this run sent to the model, and how many didn't fit. Server only. */
  onLearnings?: (used: { ids: Array<string>; omitted: number }) => void
}

export interface ReviewOptions {
  /** Effective operator limits; repository policy can only reduce them. */
  budget: ReviewLimits
  adaptive?: ReadonlyArray<AdaptiveKey>
  /** The repository's operator path filters for this run. */
  pathFilters?: ReadonlyArray<string>
  /** Active learnings for this repository. Review guidance only, never access or coverage. */
  learnings?: ReadonlyArray<ReviewLearning>
  /** Cumulative progress of an earlier pass over the same pinned change; never client-supplied. */
  resume?: ReviewCheckpoint
  /** Called with cumulative progress before `review` returns its result. */
  onCheckpoint?: (checkpoint: ReviewCheckpoint) => void
}

export type { AnswerInput, AnswerResult }

export interface Reviewer {
  review(input: ReviewInput, options: ReviewOptions): Effect.Effect<ReviewResult, Error>
  /** Answer a reply in one of Rook's threads, read-only, within the small answer budget. */
  answer(input: AnswerInput): Effect.Effect<AnswerResult>
  testProvider(config: ModelConfig): Effect.Effect<Array<ProviderCheck>, Error>
}

export interface Engines {
  readonly reviewer: Reviewer
  readonly hosts: ReadonlyArray<HostDriver>
}
