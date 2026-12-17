import type { Phase, Publication, PullRequest, PullStatus, Repository, Review } from './index'

export type ProgressChannel = 'check' | 'comment'

/**
 * An open pull request as listed by the host, with its description (untrusted author text) for
 * the automatic review gate. The description is never stored, sent to the browser or reviewed.
 */
export type OpenPullRequest = PullRequest & { description?: string }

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

/** What a maintainer can ask for in a pull request comment. */
export type CommandKind = 'review' | 'full-review' | 'pause' | 'resume' | 'resolve' | 'help'

/** A request the host verified: a human with write access, on an open PR of this repository. */
export interface HostCommand {
  id: string
  number: number
  createdAt: string
  kind: CommandKind
  /** The host's immutable user ID, never a login. */
  actorId: string
}

/**
 * A reply Rook writes on a pull request. `key` goes into a hidden marker, so an answer lost to a
 * dropped connection or a restart can be found again instead of posting twice.
 */
export interface HostWrite {
  number: number
  key: string
  body: string
}

export interface WriteDelivery {
  /** An earlier attempt may have landed. Only look for it and never write again. */
  reconcileOnly: boolean
  /** Persist the intent right before the request, inside the PR lock. False means stop. */
  beforeWrite: () => Promise<boolean>
}

export type WriteReceipt =
  | { status: 'sent'; remoteId: string }
  /** Nothing was written: the PR closed or moved, or the write is no longer wanted. */
  | { status: 'stale' }
  /** The host refused the request for good, for example for lack of permission. */
  | { status: 'denied' }
  /** Nothing was written yet. Try again later. */
  | { status: 'retry'; retryAfterMs?: number }
  /** The write may have landed but can't be found yet. Look again later, never repeat it. */
  | { status: 'missing' }

/** What an authenticated delivery may do: wake polling sooner. It never carries a decision. */
export type WebhookWake =
  | { kind: 'ping' }
  | { kind: 'ignore' }
  /** Repository refreshes its access list. */
  | { kind: 'sync' }
  /** Poll this repository now. The ID is the host's own repository ID. */
  | { kind: 'repository'; repositoryId: string }

export type WebhookVerdict =
  | { status: 'unauthorized' }
  | { status: 'malformed' }
  | { status: 'accepted'; deliveryId: string; event: string; wake: WebhookWake }

/** A raw delivery. Headers are lower-case; the body is the exact bytes that were signed. */
export interface WebhookRequest {
  headers: Readonly<Record<string, string | undefined>>
  body: Uint8Array
}

/** Server-side port. Provider credentials and API-specific clients are not wire types. */
export interface CodeHost<Connection> {
  /** `checks` says whether the host currently lets Rook write status checks, when it knows. */
  connect(config: Connection, fresh?: boolean): Promise<{ slug: string; checks?: boolean }>
  repositories(config: Connection): Promise<Array<Repository>>
  /** Read root CodeRabbit configuration only at the trusted target commit. */
  reviewConfig?(config: Connection, repo: Repository, baseSha: string): Promise<string | undefined>
  pulls(config: Connection, repo: Repository): Promise<Array<OpenPullRequest>>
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
  commands(config: Connection, repo: Repository, since: string): Promise<Array<HostCommand>>
  reportProgress(
    config: Connection,
    repo: Repository,
    channel: ProgressChannel,
    progress: HostProgress,
    delivery: ProgressDelivery,
  ): Promise<ProgressReceipt>
  /** Post Rook's own conversation comment on a pull request, at most once per key. */
  comment?(
    config: Connection,
    repo: Repository,
    write: HostWrite,
    delivery: WriteDelivery,
  ): Promise<WriteReceipt>
  /** Point the host's webhook at `url`, signed with `secret`. Optional: polling still works. */
  configureWebhook?(config: Connection, hook: { url: string; secret: string }): Promise<void>
  /** Authenticate a delivery in constant time before reading anything from it. */
  verifyWebhook?(request: WebhookRequest, secret: string): WebhookVerdict
  /** Finish a host-side registration flow (for example a GitHub App manifest). */
  completeRegistration?(
    code: string,
  ): Promise<{ connection: Connection; slug: string; webhookSecret?: string }>
}
