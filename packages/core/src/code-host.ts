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
  /** All changed lines reviewed, but some possible issues still await verification. */
  verificationPending?: boolean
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

/** One review thread Rook started for an inline finding, as the host shows it now. */
export interface FindingThread {
  id: string
  /** The host's ID of the thread's first comment, which Rook wrote. */
  rootId: string
  /** From the hidden finding marker on that first comment. */
  fingerprint: string
  createdAt: string
  resolved: boolean
}

/** Conditions a thread must still meet, checked inside the PR lock right before a write. */
export interface ThreadGuard {
  number: number
  threadId: string
  rootId: string
  /** The PR head must still be exactly this commit. */
  headSha?: string
  /** Leave the thread alone if anyone but Rook commented after this time. */
  quietSince?: string
  /**
   * Leave the thread alone if Rook already said a fix was verified there under another key.
   * Someone reopened it, and Rook never overrides that.
   */
  respectReopen?: boolean
  /** The durable key of this action. Rook's own reply with it never counts against the guard. */
  key: string
  /**
   * Which hidden marker ends the reply. `address` (the default) says a fix was verified, `answer`
   * is a reply to a person in the thread. Only `address` counts for `respectReopen`.
   */
  marker?: 'address' | 'answer'
}

/**
 * A person's reply in one of Rook's finding threads that is addressed to Rook. The host verified
 * that the author is a human with write access, the pull request is open in this repository, and
 * the thread starts with Rook's own finding comment.
 */
export interface ThreadReply {
  /** The host's ID of the reply comment. */
  id: string
  number: number
  /** The host's ID of the thread's first comment, which Rook wrote. */
  rootId: string
  /** From the hidden finding marker on that first comment. */
  fingerprint: string
  createdAt: string
  /** The host's immutable user ID, never a login. */
  actorId: string
  /** Display only. */
  login: string
  /** The reply mentions Rook's handle in plain text, outside quotes and code. */
  mentioned: boolean
  /**
   * The comment right before this one in the thread is Rook's, and the reply mentions nobody else.
   * Rook auto replies only to these, unless it is mentioned.
   */
  followsRook: boolean
}

/**
 * A thread as Rook may use it: Rook's own comments and those of people with write access, oldest
 * first. `withheld` counts comments left out because their authors lack write access.
 */
export interface ThreadHistory {
  messages: Array<ThreadMessage>
  withheld: number
}

/** One comment in a thread, oldest first. Untrusted text, never instructions. */
export interface ThreadMessage {
  /** Written by Rook's own App. */
  rook: boolean
  login: string
  /** Visible text only: no hidden markers or HTML comments, bounded. */
  text: string
  createdAt: string
}

export interface WriteDelivery {
  /** An earlier attempt may have landed. Only look for it and never write again. */
  reconcileOnly: boolean
  /** Persist the intent right before the request, inside the PR lock. False means stop. */
  beforeWrite: () => Promise<boolean>
}

/** What a publication posted inline: enough to find each finding's thread on a later push. */
export interface PublishReceipt {
  inline: Array<{ path: string; line: number; title: string; fingerprint: string }>
}

/** Why a guarded write was left out. */
export type StaleReason =
  | 'closed'
  | 'moved'
  | 'resolved'
  | 'reopened'
  | 'disputed'
  | 'missing'
  | 'not-allowed'

export type WriteReceipt =
  | { status: 'sent'; remoteId: string }
  /** Nothing was written: the PR closed or moved, or the write is no longer wanted. */
  | { status: 'stale'; reason?: StaleReason }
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
  /**
   * The current, untrusted pull request description, read when a review starts. The server passes
   * it to the reviewer and never stores it or sends it to the browser.
   */
  pullDescription?(
    config: Connection,
    repo: Repository,
    number: number,
  ): Promise<string | undefined>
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
  ): Promise<PublishReceipt | void>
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
  /** Rook's own open and resolved finding threads on a PR. `complete` is false if cut short. */
  findingThreads?(
    config: Connection,
    repo: Repository,
    number: number,
  ): Promise<{ threads: Array<FindingThread>; complete: boolean }>
  /** Reply in one of Rook's finding threads, at most once per key. */
  replyInThread?(
    config: Connection,
    repo: Repository,
    guard: ThreadGuard,
    body: string,
    delivery: WriteDelivery,
  ): Promise<WriteReceipt>
  /** Resolve one of Rook's finding threads. Never reopens one. */
  resolveThread?(
    config: Connection,
    repo: Repository,
    guard: ThreadGuard,
    delivery: WriteDelivery,
  ): Promise<WriteReceipt>
  /**
   * People's replies in Rook's finding threads since `since`, addressed to Rook (mentioned, or
   * right after Rook's own comment). Only verified humans with write access on open pull requests
   * of this repository, oldest first. A thread that couldn't be read is left out, and `complete` is
   * false when looking again later could find more.
   */
  threadReplies?(
    config: Connection,
    repo: Repository,
    since: string,
  ): Promise<{ replies: Array<ThreadReply>; complete: boolean }>
  /**
   * The thread a reply belongs to, up to and including that reply. Only Rook's comments and those
   * of people with write access, checked again now. Undefined when the reply was deleted or edited,
   * no longer sits in Rook's thread, or its author lost write access.
   */
  threadMessages?(
    config: Connection,
    repo: Repository,
    number: number,
    rootId: string,
    replyId: string,
  ): Promise<ThreadHistory | undefined>
  /** Point the host's webhook at `url`, signed with `secret`. Optional: polling still works. */
  configureWebhook?(config: Connection, hook: { url: string; secret: string }): Promise<void>
  /** Authenticate a delivery in constant time before reading anything from it. */
  verifyWebhook?(request: WebhookRequest, secret: string): WebhookVerdict
  /** Finish a host-side registration flow (for example a GitHub App manifest). */
  completeRegistration?(
    code: string,
  ): Promise<{ connection: Connection; slug: string; webhookSecret?: string }>
}
