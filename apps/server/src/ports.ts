import type {
  ModelLimits,
  Progress,
  ProviderCheck,
  PullRequest,
  PullStatus,
  Publication,
  Repository,
  Review,
  ReviewLimits,
  ReviewResult,
} from '@rook/core'
import type { AdaptiveKey, ReviewCheckpoint, ReviewMemory, Baseline } from '@rook/reviewer'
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
  model: ModelConfig
  automatic?: boolean
  baseline?: Baseline
  onMemory?: (memory: ReviewMemory) => void
  onProgress?: (p: Progress) => void
  onContext?: (c: { diff: string; policy: Array<string> }) => void
}

export interface ReviewOptions {
  /** Effective operator limits; repository policy can only reduce them. */
  budget: ReviewLimits
  adaptive?: ReadonlyArray<AdaptiveKey>
  /** The repository's operator path filters for this run. */
  pathFilters?: ReadonlyArray<string>
  /** Cumulative progress of an earlier pass over the same pinned change; never client-supplied. */
  resume?: ReviewCheckpoint
  /** Called with cumulative progress before `review` returns its result. */
  onCheckpoint?: (checkpoint: ReviewCheckpoint) => void
}

export interface Reviewer {
  review(input: ReviewInput, options: ReviewOptions): Effect.Effect<ReviewResult, Error>
  testProvider(config: ModelConfig): Effect.Effect<Array<ProviderCheck>, Error>
}

export interface AppConfig {
  appId: string
  privateKey: string
}

export interface GitHub {
  connect(config: AppConfig, fresh?: boolean): Promise<{ slug: string }>
  repositories(config: AppConfig): Promise<Array<Repository>>
  pulls(config: AppConfig, repo: Repository): Promise<Array<PullRequest>>
  pullStatus(config: AppConfig, repo: Repository, number: number): Promise<PullStatus>
  withSnapshot<T>(
    config: AppConfig,
    repo: Repository,
    pr: PullRequest,
    signal: AbortSignal,
    run: (cwd: string) => Promise<T>,
  ): Promise<T>
  publication(review: Review, descriptionSummary?: boolean): Publication
  publish(
    config: AppConfig,
    repo: Repository,
    review: Review,
    signDescription?: (text: string) => string,
  ): Promise<void>
  publishOnce(
    config: AppConfig,
    repo: Repository,
    review: Review,
    approval: {
      plan: Publication
      onWrite: () => void
      signDescription?: (text: string) => string
    },
  ): Promise<void>
  commands(
    config: AppConfig,
    repo: Repository,
    since: string,
  ): Promise<Array<{ id: string; number: number; createdAt: string }>>
}

export interface Engines {
  readonly reviewer: Reviewer
  readonly github: GitHub
}
