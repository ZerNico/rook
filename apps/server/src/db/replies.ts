// Durable state for answers in Rook's review threads and the learnings they produce. Every write
// is one transaction, so a replayed poll, webhook or restart never answers or saves anything twice.
import { MAX_LEARNINGS, normalizeLearningText } from '@rook/core'
import type { AppliedLearning, PullRequest, Repository, ThreadReply } from '@rook/core'
import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import type { makeWithDefaults } from 'drizzle-orm/effect-sqlite-node'
import { Effect } from 'effect'
import { createHash, randomBytes } from 'node:crypto'
import { connectionKey } from '../hosts'
import type { HostIdentity } from '../hosts'
import {
  events as eventsTable,
  hostActions as actionsTable,
  hostConnection as hostTable,
  learnings as learningsTable,
  repositories as repositoriesTable,
  reviews as reviewsTable,
  threadReplies as repliesTable,
} from './schema'
import type { LearningState, ReplyState } from './schema'

type Db = Effect.Success<ReturnType<typeof makeWithDefaults>>
type Tx = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>

export type ReplyRow = typeof repliesTable.$inferSelect
export type LearningRow = typeof learningsTable.$inferSelect

/** At most this many answers per pull request in ten minutes, and per day. */
export const PR_BURST = { count: 3, ms: 10 * 60_000 }
export const PR_DAY = { count: 10, ms: 24 * 60 * 60_000 }
/** And per installation in an hour. */
export const INSTALLATION_HOUR = { count: 30, ms: 60 * 60_000 }
/** A reply that waited this long is no longer answered. */
export const REPLY_TTL_MS = 15 * 60_000

const iso = (ms: number) => new Date(ms).toISOString()
const now = () => new Date().toISOString()

/** One copy of the same guidance per repository, whatever its case or spacing. */
export const learningDigest = (text: string, path: string | null) =>
  createHash('sha256')
    .update(
      JSON.stringify([normalizeLearningText(text).toLowerCase(), path?.toLowerCase() ?? null]),
    )
    .digest('hex')

/** States that spent, or may have spent, a model request. They count toward the limits. */
const ADMITTED: Array<ReplyState> = ['queued', 'running', 'answered', 'failed']

export interface ReplyAdmission {
  reply: ThreadReply
  host: HostIdentity
  polled: Repository
  pr: PullRequest
  provider?: { id: string; model: string }
  /** Clock for the rate limits. */
  time: number
}

export interface ReplyOutcome {
  state: Extract<ReplyState, 'answered' | 'failed' | 'skipped'>
  reason?: string
  usage?: {
    requests: number
    toolCalls: number
    inputTokens: number | null
    outputTokens: number | null
  }
  /** The answer confirmed the fix at `headSha`, so a review of that commit needn't repeat it. */
  fixed?: boolean
  /** Guidance the answer found, already checked. */
  learning?: { text: string; path: string | null }
  /** The head the answer read. The post waits on it: a later push leaves the answer unsent. */
  headSha?: string
  /** Save the learning as pending even when the repository doesn't ask for approval. */
  learningPending?: boolean
  /** Rook's reply on the host, given whether a learning was saved and how. Undefined: none. */
  body: (saved: LearningState | undefined) => string | undefined
}

/** Count admitted answers since `ms` for one pull request or one installation. */
const countSince = (tx: Tx, ms: number, where: SQL | undefined) =>
  tx
    .select({ n: sql<number>`count(*)` })
    .from(repliesTable)
    .where(and(where, inArray(repliesTable.state, ADMITTED), gt(repliesTable.queuedAt, iso(ms))))
    .pipe(Effect.map((rows) => Number(rows[0]?.n ?? 0)))

const snapshotEvent = (tx: Tx) =>
  tx.insert(eventsTable).values({ reviewId: null, kind: 'snapshot', at: now() })

const toApplied = (row: LearningRow): AppliedLearning => ({
  id: row.id,
  text: row.text,
  path: row.path,
})

export const makeReplyStore = (db: Db) => {
  return {
    /**
     * Accept one reply for an answer, once. Checks in the same transaction that the connection,
     * repository and its switches are what the poll saw, then applies the rate limits. `stale`
     * writes nothing, `duplicate` means it was handled before.
     */
    admitReply: (input: ReplyAdmission) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const { reply, host, polled, pr, provider, time } = input
          const [connection] = yield* tx.select().from(hostTable).limit(1)
          const [repo] = yield* tx
            .select()
            .from(repositoriesTable)
            .where(eq(repositoriesTable.id, polled.id))
          if (
            !connection ||
            connectionKey(connection) !== connectionKey(host) ||
            !repo?.active ||
            !repo.enabled ||
            !repo.publish ||
            !repo.replyInThreads ||
            repo.installationId !== (polled.installationId ?? 0)
          ) {
            return 'stale' as const
          }
          // A repository that was publishing before answers existed starts its window now, so
          // nothing written before the upgrade ever gets an answer.
          if (repo.repliesSince === null) {
            yield* tx
              .update(repositoriesTable)
              .set({ repliesSince: now() })
              .where(and(eq(repositoriesTable.id, repo.id), isNull(repositoriesTable.repliesSince)))
            return 'early' as const
          }
          // Replies from before answering was switched on never get one.
          if (
            repo.repliesSince !== null &&
            Date.parse(reply.createdAt) < Date.parse(repo.repliesSince)
          ) {
            return 'early' as const
          }
          const [known] = yield* tx
            .select({ id: repliesTable.id })
            .from(repliesTable)
            .where(eq(repliesTable.id, reply.id))
          if (known) {
            return 'duplicate' as const
          }
          const pull = and(
            eq(repliesTable.repositoryId, polled.id),
            eq(repliesTable.number, reply.number),
          )
          const limited =
            (yield* countSince(tx, time - PR_BURST.ms, pull)) >= PR_BURST.count ||
            (yield* countSince(tx, time - PR_DAY.ms, pull)) >= PR_DAY.count ||
            (yield* countSince(
              tx,
              time - INSTALLATION_HOUR.ms,
              eq(repliesTable.installationId, repo.installationId),
            )) >= INSTALLATION_HOUR.count
          const at = now()
          const state: ReplyState = !provider ? 'skipped' : limited ? 'limited' : 'queued'
          yield* tx.insert(repliesTable).values({
            id: reply.id,
            repositoryId: polled.id,
            installationId: repo.installationId,
            connection: connectionKey(host),
            number: reply.number,
            rootId: reply.rootId,
            fingerprint: reply.fingerprint,
            actorId: reply.actorId,
            login: reply.login,
            pr,
            providerId: provider?.id ?? null,
            model: provider?.model ?? null,
            state,
            reason: !provider ? 'no-provider' : limited ? 'rate-limit' : null,
            createdAt: reply.createdAt,
            queuedAt: iso(time),
            updatedAt: at,
          })
          yield* snapshotEvent(tx)
          return state
        }),
      ),

    /** Take the oldest waiting reply. Replies that waited too long are let go first. */
    claimReply: (time: number) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const at = now()
          yield* tx
            .update(repliesTable)
            .set({ state: 'skipped', reason: 'expired', updatedAt: at })
            .where(
              and(
                eq(repliesTable.state, 'queued'),
                lt(repliesTable.queuedAt, iso(time - REPLY_TTL_MS)),
              ),
            )
          const [next] = yield* tx
            .select({ id: repliesTable.id })
            .from(repliesTable)
            .where(eq(repliesTable.state, 'queued'))
            .orderBy(asc(repliesTable.queuedAt), asc(repliesTable.id))
            .limit(1)
          if (!next) {
            return undefined
          }
          const [claimed] = yield* tx
            .update(repliesTable)
            .set({ state: 'running', updatedAt: at })
            .where(and(eq(repliesTable.id, next.id), eq(repliesTable.state, 'queued')))
            .returning()
          return claimed
        }),
      ),

    replyRow: (id: string) =>
      db
        .select()
        .from(repliesTable)
        .where(eq(repliesTable.id, id))
        .pipe(Effect.map((rows) => rows[0])),

    setReplyThread: (id: string, threadId: string) =>
      db
        .update(repliesTable)
        .set({ threadId, updatedAt: now() })
        .where(and(eq(repliesTable.id, id), eq(repliesTable.state, 'running'))),

    /**
     * Settle a running reply: usage, any learning and Rook's answer in the outbox, all at once.
     * False when the row was no longer running, so nothing is written twice.
     */
    finishReply: (id: string, outcome: ReplyOutcome) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const at = now()
          const [row] = yield* tx
            .update(repliesTable)
            .set({
              state: outcome.state,
              reason: outcome.reason ?? null,
              ...(outcome.usage
                ? {
                    requests: outcome.usage.requests,
                    toolCalls: outcome.usage.toolCalls,
                    inputTokens: outcome.usage.inputTokens,
                    outputTokens: outcome.usage.outputTokens,
                  }
                : null),
              updatedAt: at,
            })
            .where(and(eq(repliesTable.id, id), eq(repliesTable.state, 'running')))
            .returning()
          if (!row) {
            return false
          }
          const [repo] = yield* tx
            .select()
            .from(repositoriesTable)
            .where(eq(repositoriesTable.id, row.repositoryId))
          let saved: LearningState | undefined
          let learningId: string | undefined
          if (outcome.state === 'answered' && outcome.learning && repo) {
            const [count] = yield* tx
              .select({ n: sql<number>`count(*)` })
              .from(learningsTable)
              .where(eq(learningsTable.repositoryId, row.repositoryId))
            // A full list never pushes out guidance someone already relies on.
            if (Number(count?.n ?? 0) < MAX_LEARNINGS) {
              const state: LearningState =
                repo.approveLearnings || outcome.learningPending ? 'pending' : 'active'
              const [inserted] = yield* tx
                .insert(learningsTable)
                .values({
                  id: randomBytes(12).toString('hex'),
                  repositoryId: row.repositoryId,
                  text: normalizeLearningText(outcome.learning.text),
                  path: outcome.learning.path,
                  state,
                  digest: learningDigest(outcome.learning.text, outcome.learning.path),
                  authorLogin: row.login,
                  authorId: row.actorId,
                  sourceNumber: row.number,
                  sourceCommentId: row.id,
                  sourceReplyId: row.id,
                  createdAt: at,
                  updatedAt: at,
                })
                .onConflictDoNothing()
                .returning({ id: learningsTable.id })
              if (inserted) {
                saved = state
                learningId = inserted.id
              }
            }
          }
          const body = outcome.body(saved)
          let actionId: string | undefined
          if (body && row.threadId) {
            const [action] = yield* tx
              .insert(actionsTable)
              .values({
                id: randomBytes(16).toString('hex'),
                key: `answer:${row.id}`,
                kind: 'answer',
                connection: row.connection,
                installationId: row.installationId,
                repositoryId: row.repositoryId,
                number: row.number,
                body,
                headSha: outcome.headSha ?? row.pr.headSha,
                target: {
                  rootId: row.rootId,
                  threadId: row.threadId,
                  ...(outcome.fixed ? { fixed: true } : null),
                },
                step: 'reply',
                createdAt: at,
                updatedAt: at,
              })
              .onConflictDoNothing()
              .returning({ id: actionsTable.id })
            actionId = action?.id
          }
          if (learningId || actionId) {
            yield* tx
              .update(repliesTable)
              .set({ learningId: learningId ?? null, actionId: actionId ?? null })
              .where(eq(repliesTable.id, id))
          }
          yield* snapshotEvent(tx)
          return true
        }),
      ),

    /** A restart stopped these mid-answer. Never answered again: the request may have been billed. */
    recoverReplies: () =>
      db
        .update(repliesTable)
        .set({ state: 'failed', reason: 'interrupted', updatedAt: now() })
        .where(eq(repliesTable.state, 'running'))
        .returning({ id: repliesTable.id })
        .pipe(Effect.map((rows) => rows.length)),

    /** Recent answers on a repository and the last 30 days of usage. */
    replyActivity: (repositoryId: string, time: number) =>
      Effect.gen(function* () {
        const items = yield* db
          .select()
          .from(repliesTable)
          .where(eq(repliesTable.repositoryId, repositoryId))
          .orderBy(desc(repliesTable.queuedAt), desc(repliesTable.id))
          .limit(20)
        const [totals] = yield* db
          .select({
            replies: sql<number>`count(*)`,
            requests: sql<number>`coalesce(sum(${repliesTable.requests}), 0)`,
            input: sql<number>`coalesce(sum(${repliesTable.inputTokens}), 0)`,
            output: sql<number>`coalesce(sum(${repliesTable.outputTokens}), 0)`,
            missing: sql<number>`coalesce(sum(case when ${repliesTable.requests} > 0 and (${repliesTable.inputTokens} is null or ${repliesTable.outputTokens} is null) then 1 else 0 end), 0)`,
          })
          .from(repliesTable)
          .where(
            and(
              eq(repliesTable.repositoryId, repositoryId),
              inArray(repliesTable.state, ['answered', 'failed']),
              gt(repliesTable.queuedAt, iso(time - 30 * 24 * 60 * 60_000)),
            ),
          )
        return { items, totals }
      }),

    // --- learnings ---
    /** Pending first, then active, then disabled, each newest first. */
    learnings: (repositoryId: string) =>
      db
        .select()
        .from(learningsTable)
        .where(eq(learningsTable.repositoryId, repositoryId))
        .orderBy(
          sql`case ${learningsTable.state} when 'pending' then 0 when 'active' then 1 else 2 end`,
          desc(learningsTable.updatedAt),
          asc(learningsTable.id),
        ),

    /** What a review may use: active learnings only, never pending or disabled ones. */
    activeLearnings: (repositoryId: string) =>
      db
        .select()
        .from(learningsTable)
        .where(
          and(eq(learningsTable.repositoryId, repositoryId), eq(learningsTable.state, 'active')),
        )
        .orderBy(asc(learningsTable.id))
        .pipe(Effect.map((rows) => rows.map(toApplied))),

    /**
     * Edit, approve, enable or disable one learning. `conflict` when the same guidance already
     * exists, `invalid` for a move back to pending. Undefined when it isn't there.
     */
    updateLearning: (
      repositoryId: string,
      id: string,
      next: { text: string; path: string | null; state: LearningState; updatedAt: string },
    ) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const [row] = yield* tx
            .select()
            .from(learningsTable)
            .where(and(eq(learningsTable.id, id), eq(learningsTable.repositoryId, repositoryId)))
          if (!row) {
            return undefined
          }
          if (row.updatedAt !== next.updatedAt) {
            return 'stale' as const
          }
          if (next.state === 'pending' && row.state !== 'pending') {
            return 'invalid' as const
          }
          const text = normalizeLearningText(next.text)
          const digest = learningDigest(text, next.path)
          const [clash] = yield* tx
            .select({ id: learningsTable.id })
            .from(learningsTable)
            .where(
              and(
                eq(learningsTable.repositoryId, repositoryId),
                eq(learningsTable.digest, digest),
                ne(learningsTable.id, id),
              ),
            )
          if (clash) {
            return 'conflict' as const
          }
          const [updated] = yield* tx
            .update(learningsTable)
            .set({ text, path: next.path, state: next.state, digest, updatedAt: now() })
            .where(eq(learningsTable.id, id))
            .returning()
          yield* snapshotEvent(tx)
          return updated
        }),
      ),

    deleteLearning: (repositoryId: string, id: string) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const deleted = yield* tx
            .delete(learningsTable)
            .where(and(eq(learningsTable.id, id), eq(learningsTable.repositoryId, repositoryId)))
            .returning({ id: learningsTable.id })
          if (deleted.length > 0) {
            yield* snapshotEvent(tx)
          }
          return deleted.length > 0
        }),
      ),

    /**
     * Record which learnings a review sent, once per review. A requeued run after a restart keeps
     * the first record, so each review counts once.
     */
    noteLearnings: (reviewId: string, applied: Array<AppliedLearning>) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const [row] = yield* tx
            .update(reviewsTable)
            .set({ learnings: applied })
            .where(and(eq(reviewsTable.id, reviewId), isNull(reviewsTable.learnings)))
            .returning({ id: reviewsTable.id })
          if (row && applied.length > 0) {
            yield* tx
              .update(learningsTable)
              .set({ reviews: sql`${learningsTable.reviews} + 1` })
              .where(
                inArray(
                  learningsTable.id,
                  applied.map((l) => l.id),
                ),
              )
          }
          return Boolean(row)
        }),
      ),

    /** Findings this pull request's publications posted inline, newest review first. */
    publishedFindings: (repositoryId: string, number: number) =>
      db
        .select({
          id: reviewsTable.id,
          inline: reviewsTable.inline,
          result: reviewsTable.result,
        })
        .from(reviewsTable)
        .where(
          and(
            eq(reviewsTable.repositoryId, repositoryId),
            eq(reviewsTable.number, number),
            eq(reviewsTable.publication, 'published'),
          ),
        )
        .orderBy(desc(reviewsTable.createdAt), desc(reviewsTable.id)),
  }
}
