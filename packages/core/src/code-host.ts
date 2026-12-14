import type { Phase, Publication, PullRequest, PullStatus, Repository, Review } from './index'

export type ProgressChannel = 'check' | 'comment'

/** A public projection, not a review, transcript, or arbitrary Markdown. */
export interface HostProgress {
  runId: string
  pr: Pick<PullRequest, 'number' | 'base' | 'baseSha' | 'headSha' | 'draft' | 'fork'>
  phase: Phase
  createdAt: string
  updatedAt: string
  files?: { completed: number; total: number }
  verifications?: { completed: number; total: number }
  findings?: number
  outcome?:
    | 'success'
    | 'findings'
    | 'incomplete'
    | 'failure'
    | 'cancelled'
    | 'superseded'
    | 'unconfirmed'
}

export interface ProgressDelivery {
  remoteId?: string
  /** A previous create may have reached the service. Locate it; never POST again. */
  reconcileOnly: boolean
  /** Recheck consent and run freshness, inside the publication lock before each write. */
  canWrite: () => Promise<boolean>
  /** Persist intent immediately before a non-idempotent POST. False means stop. */
  beforeCreate: () => Promise<boolean>
}
export type ProgressReceipt =
  | { status: 'sent'; remoteId: string }
  | { status: 'unsupported' | 'stale' }
  /** Only a definitive refusal of this POST permits releasing its creation intent. */
  | { status: 'retry'; createRefused?: boolean; retryAfterMs?: number }

/** Server-side port. Provider credentials and API-specific clients are not wire types. */
export interface CodeHost<Connection> {
  connect(config: Connection, fresh?: boolean): Promise<{ slug: string }>
  repositories(config: Connection): Promise<Array<Repository>>
  /** Read root CodeRabbit configuration only at the trusted target commit. */
  reviewConfig?(config: Connection, repo: Repository, baseSha: string): Promise<string | undefined>
  pulls(config: Connection, repo: Repository): Promise<Array<PullRequest>>
  pullStatus(config: Connection, repo: Repository, number: number): Promise<PullStatus>
  withSnapshot<T>(
    config: Connection,
    repo: Repository,
    pr: PullRequest,
    signal: AbortSignal,
    run: (cwd: string) => Promise<T>,
  ): Promise<T>
  publication(review: Review, descriptionSummary?: boolean): Publication
  publish(
    config: Connection,
    repo: Repository,
    review: Review,
    signDescription?: (text: string) => string,
    canCreateSummary?: () => Promise<boolean>,
  ): Promise<void>
  publishOnce(
    config: Connection,
    repo: Repository,
    review: Review,
    approval: {
      plan: Publication
      onWrite: () => void
      canCreateSummary?: () => Promise<boolean>
      signDescription?: (text: string) => string
    },
  ): Promise<void>
  commands(
    config: Connection,
    repo: Repository,
    since: string,
  ): Promise<Array<{ id: string; number: number; createdAt: string }>>
  reportProgress(
    config: Connection,
    repo: Repository,
    channel: ProgressChannel,
    progress: HostProgress,
    delivery: ProgressDelivery,
  ): Promise<ProgressReceipt>
}
