import type {
  CommandKind,
  Phase,
  Progress,
  ProgressChannel,
  PullRequest,
  ReviewResult,
} from '@rook/core'
import type { AddressedProofs, ReviewMemory, ReviewCheckpoint } from '@rook/reviewer'
import { sql } from 'drizzle-orm'
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

export type EventKind = 'activity' | 'review' | 'snapshot'
export type Trigger = 'manual' | 'automatic' | 'command'
export type PublicationState = 'none' | 'pending' | 'published' | 'ambiguous'

/**
 * Server-only resume state of an incomplete review. The checkpoint is opaque cumulative progress
 * from the reviewer; the provider `model` and `origin` and the `pathFilters` pin the scope it was
 * produced under. Never part of a DTO.
 */
export interface Continuation {
  checkpoint: ReviewCheckpoint
  model: string
  origin: string
  pathFilters: Array<string>
}

/** Per-pass progress shown for multi-pass reviews; counters are cumulative including this pass. */
export interface SeriesProgress {
  pass: number
  /** Findings of all earlier passes. */
  priorFindings: number
  completedFiles: number
  totalFiles: number
  reviewedLines: number
}

/** One inline finding as posted: the thread's fingerprint and what it was about. */
export interface PostedFinding {
  path: string
  /** Absent on rows from before it was recorded. Those never match a fix. */
  line?: number
  title: string
  fingerprint: string
}

/** Phases in which a review no longer occupies its parent's continuation slot. */
export const DEAD_PHASES = ['failed', 'cancelled', 'superseded'] as const

/** Instance metadata: instance id and authenticated key marker. */
export const meta = sqliteTable('meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
})

export const providers = sqliteTable('providers', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  baseUrl: text('base_url').notNull(),
  model: text('model').notNull(),
  /** AES-256-GCM sealed API key (see secret.ts); never returned to clients. */
  apiKeySealed: text('api_key_sealed'),
  /** Operator overrides for this exact endpoint + model profile; null means unset. */
  contextWindowTokens: integer('context_window_tokens'),
  maxInputTokens: integer('max_input_tokens'),
  maxOutputTokens: integer('max_output_tokens'),
  /** Limits the endpoint itself reported on an explicit provider test; never client-supplied. */
  detectedContextWindowTokens: integer('detected_context_window_tokens'),
  detectedMaxInputTokens: integer('detected_max_input_tokens'),
  detectedMaxOutputTokens: integer('detected_max_output_tokens'),
  createdAt: text('created_at').notNull(),
})

/** Single active connection. Keep v0.1 physical table/column names for upgrades. */
export const hostConnection = sqliteTable('github_app', {
  provider: text('provider').notNull().default('github'),
  origin: text('origin').notNull().default('https://github.com'),
  id: integer('id').primaryKey(),
  account: text('app_id').notNull(),
  slug: text('slug').notNull(),
  credentialSealed: text('private_key_sealed').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const repositories = sqliteTable('repositories', {
  progressChecks: integer('progress_checks', { mode: 'boolean' }).notNull().default(true),
  progressComment: integer('progress_comment', { mode: 'boolean' }).notNull().default(true),
  id: text('id').primaryKey(),
  fullName: text('full_name').notNull(),
  installationId: integer('installation_id').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  publish: integer('publish', { mode: 'boolean' }).notNull().default(false),
  summaryDisabled: integer('summary_disabled', { mode: 'boolean' }).notNull().default(false),
  descriptionSummary: integer('description_summary', { mode: 'boolean' }).notNull().default(false),
  /** Present in the latest GitHub sync; repositories no longer accessible are kept but inactive. */
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  // Null on previously enabled repositories: keep following their existing PRs.
  automaticSince: text('automatic_since'),
  baseBranches: text('base_branches', { mode: 'json' }).$type<Array<string>>(),
  lastPolledAt: text('last_polled_at'),
  commandsSince: text('commands_since'),
  /** Operator-chosen path filters (JSON array); null means none. Survives sync and restart. */
  pathFilters: text('path_filters', { mode: 'json' }).$type<Array<string>>(),
  /** Operator skip rules for automatic reviews (JSON arrays); null means none. */
  skipAuthors: text('skip_authors', { mode: 'json' }).$type<Array<string>>(),
  skipTitleKeywords: text('skip_title_keywords', { mode: 'json' }).$type<Array<string>>(),
  /** Reply and resolve a thread once a later push verifiably fixes it. Publishing only. */
  resolveAddressed: integer('resolve_addressed', { mode: 'boolean' }).notNull().default(true),
})

export const reviews = sqliteTable(
  'reviews',
  {
    id: text('id').primaryKey(),
    repositoryId: text('repository_id').notNull(),
    repo: text('repo').notNull(),
    number: integer('number').notNull(),
    pr: text('pr', { mode: 'json' }).$type<PullRequest>().notNull(),
    headSha: text('head_sha').notNull(),
    baseSha: text('base_sha').notNull(),
    phase: text('phase').$type<Phase>().notNull(),
    preview: integer('preview', { mode: 'boolean' }).notNull(),
    trigger: text('trigger').$type<Trigger>().notNull(),
    providerId: text('provider_id').notNull(),
    model: text('model').notNull(),
    /** Unique for automatic runs (installation/repo/PR/base/head); null for explicit requests. */
    runKey: text('run_key'),
    /** The comment command that asked for this run. Only `review` may reuse automatic history. */
    command: text('command').$type<'review' | 'full-review'>(),
    error: text('error'),
    result: text('result', { mode: 'json' }).$type<ReviewResult>(),
    diff: text('diff'),
    policy: text('policy', { mode: 'json' }).$type<Array<string>>(),
    // Legacy: budgeted automatic continuation was removed. Old rows keep their value, which is
    // never read or written again. Kept so existing databases need no migration.
    legacyAutoContinue: text('auto_continue', { mode: 'json' }).$type<unknown>(),
    memory: text('memory', { mode: 'json' }).$type<ReviewMemory>(),
    attempts: integer('attempts').notNull().default(0),
    // Legacy nullable column; startup recovery owns all interrupted work in the single process.
    leaseUntil: text('lease_until'),
    cancelRequested: integer('cancel_requested', { mode: 'boolean' }).notNull().default(false),
    // Freeze the selected output mode when publication starts, not when inference runs.
    summaryDisabled: integer('summary_disabled', { mode: 'boolean' }).notNull().default(false),
    descriptionSummary: integer('description_summary', { mode: 'boolean' })
      .notNull()
      .default(false),
    publication: text('publication').$type<PublicationState>().notNull().default('none'),
    /** The review this one continues. Null for ordinary reviews and all pre-series data. */
    parentId: text('parent_id'),
    /** Present only for continuable runs and their descendants. */
    series: text('series', { mode: 'json' }).$type<SeriesProgress>(),
    /** Server only: earlier findings this run verified as fixed in code it read. */
    proofs: text('proofs', { mode: 'json' }).$type<AddressedProofs>(),
    /** Server only: what the publication posted inline, to find each thread again later. */
    inline: text('inline', { mode: 'json' }).$type<Array<PostedFinding>>(),
    /** Server-only; present only when this run's result is incomplete and can be continued. */
    continuation: text('continuation', { mode: 'json' }).$type<Continuation>(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('reviews_run_key').on(t.runKey),
    // At most one live (queued, running or finished) continuation per review; a failed or
    // cancelled child frees the slot so the operator is never stranded.
    uniqueIndex('reviews_live_child')
      .on(t.parentId)
      .where(
        sql`${t.parentId} is not null and ${t.phase} not in ('failed', 'cancelled', 'superseded')`,
      ),
    index('reviews_phase').on(t.phase, t.createdAt),
    index('reviews_pr').on(t.repositoryId, t.number),
  ],
)

/** Durable, global monotonic event log used for SSE replay and review activity. */
export const events = sqliteTable(
  'events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    reviewId: text('review_id'),
    kind: text('kind').$type<EventKind>().notNull(),
    payload: text('payload', { mode: 'json' }).$type<Progress>(),
    at: text('at').notNull(),
  },
  (t) => [index('events_review').on(t.reviewId, t.id)],
)

/** What Rook did with a command. Rows from before commands had kinds have none. */
export type CommandOutcome =
  | 'queued'
  | 'no-provider'
  | 'paused'
  | 'already-paused'
  | 'resumed'
  | 'already-on'
  | 'resolving'
  | 'help'
  | 'unavailable'
  | 'ignored'

/** Processed PR command comments, deduplicated by host comment id. Never the comment text. */
export const commands = sqliteTable('commands', {
  id: text('id').primaryKey(),
  repositoryId: text('repository_id').notNull(),
  number: integer('number').notNull(),
  createdAt: text('created_at').notNull(),
  reviewId: text('review_id'),
  kind: text('kind').$type<CommandKind>().notNull().default('review'),
  actorId: text('actor_id'),
  outcome: text('outcome').$type<CommandOutcome>(),
})

/** Per pull request automation state. Survives restarts, closing and reopening. */
export const pullStates = sqliteTable(
  'pull_states',
  {
    repositoryId: text('repository_id').notNull(),
    number: integer('number').notNull(),
    paused: integer('paused', { mode: 'boolean' }).notNull().default(false),
    /** The command that last changed it. */
    commandId: text('command_id'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.repositoryId, t.number] })],
)

export type ActionKind = 'ack' | 'resolve' | 'address'
/** `ready` is due. `sending` means a write may have gone out: only look for it, never repeat it. */
export type ActionState = 'ready' | 'sending' | 'done' | 'skipped' | 'failed' | 'uncertain'
export type ActionStep = 'discover' | 'reply' | 'resolve' | 'done'

/** One thread an explicit resolve request found, and what happened to it. */
export interface ResolveTarget {
  threadId: string
  rootId: string
  /**
   * `already` was resolved by someone else meanwhile and isn't counted. `reopened` is a thread
   * Rook resolved before that a person opened again, which Rook leaves alone.
   */
  state: 'pending' | 'sending' | 'resolved' | 'denied' | 'unknown' | 'already' | 'reopened'
}

/** Server-only details of a durable GitHub action. No comment text from GitHub, no credentials. */
export interface ActionTarget {
  /** Explicit resolve: the threads found when the request was handled. */
  threads?: Array<ResolveTarget>
  /** Discovery hit a page limit, so the count may be short. */
  incomplete?: boolean
  /** When the request was made. Threads started later are left alone. */
  requestedAt?: string
  /** Addressed finding: index in the follow-up list of `reviewId`. */
  index?: number
  /** Fingerprint of the earlier inline comment this finding was posted as. */
  fingerprint?: string
  /** Where the recheck verified the fix, at `headSha`. */
  path?: string
  line?: number
  threadId?: string
  rootId?: string
}

/**
 * Durable outbox for Rook's own replies and thread changes on the host. A row is committed
 * before any request, a write is marked `sending` before it goes out, and a lost answer is only
 * ever looked up, never sent again.
 */
export const hostActions = sqliteTable(
  'host_actions',
  {
    id: text('id').primaryKey(),
    /** Unique per intent, so a replayed command or publication never adds a second one. */
    key: text('key').notNull(),
    kind: text('kind').$type<ActionKind>().notNull(),
    connection: text('connection').notNull(),
    installationId: integer('installation_id'),
    repositoryId: text('repository_id').notNull(),
    number: integer('number').notNull(),
    reviewId: text('review_id'),
    commandId: text('command_id'),
    /** Rook's own reply text, never text from the host or the model. */
    body: text('body'),
    headSha: text('head_sha'),
    target: text('target', { mode: 'json' }).$type<ActionTarget>(),
    step: text('step').$type<ActionStep>().notNull(),
    state: text('state').$type<ActionState>().notNull().default('ready'),
    /** A short code saying why it stopped, never a host error message. */
    reason: text('reason'),
    remoteId: text('remote_id'),
    attempts: integer('attempts').notNull().default(0),
    dueAt: integer('due_at').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('host_actions_key').on(t.key),
    index('host_actions_due').on(t.state, t.dueAt),
    index('host_actions_pr').on(t.repositoryId, t.number),
    index('host_actions_review').on(t.reviewId),
  ],
)

/** Durable per-channel delivery intent. No body, source, transcript or credentials. */
export const hostProgress = sqliteTable(
  'host_progress',
  {
    reviewId: text('review_id').notNull(),
    channel: text('channel').$type<ProgressChannel>().notNull(),
    connection: text('connection').notNull(),
    installationId: integer('installation_id'),
    remoteId: text('remote_id'),
    attempted: integer('attempted', { mode: 'boolean' }).notNull().default(false),
    lastSent: text('last_sent'),
    failures: integer('failures').notNull().default(0),
    dueAt: integer('due_at').notNull().default(0),
  },
  (t) => [
    uniqueIndex('host_progress_key').on(t.reviewId, t.channel),
    index('host_progress_due').on(t.dueAt),
  ],
)
