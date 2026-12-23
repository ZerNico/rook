import { Effect, Semaphore } from 'effect'
import type { Repository, WriteReceipt } from '@rook/core'
import { connectionKey, ownsRepository } from './hosts'
import type { HostConfig, HostDriver } from './hosts'
import type { ActionRow, CommandReply, Store } from './db/store'
import type { Logger } from './app'

/** Five lookups over roughly a quarter of an hour, then Rook stops guessing. */
const MAX_LOOKUPS = 5
const LOOKUP_MS = 60_000
/** Nothing was written yet: wait at least this long, doubling up to the longest wait. */
const RETRY_MS = 60_000
const MAX_RETRY_MS = 30 * 60_000
/** An action that still couldn't write after this long gives up. */
const EXPIRY_MS = 24 * 3_600_000

/** How long the host asked Rook to stay away, when the error says so. */
const retryAfterOf = (error: unknown, depth = 0): number | undefined => {
  if (typeof error !== 'object' || error === null || depth > 3) {
    return undefined
  }
  const value: unknown = Object.getOwnPropertyDescriptor(error, 'retryAfterMs')?.value
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value
  }
  // Effect wraps a rejected promise. The host's own error is its cause.
  return retryAfterOf(Object.getOwnPropertyDescriptor(error, 'cause')?.value, depth + 1)
}

const retryOf = (error: unknown) => {
  const ms = retryAfterOf(error)
  return ms === undefined ? {} : { retryAfterMs: ms }
}

/**
 * Try again later when nothing was written: honour the host's retry time, back off, and give
 * up once the action is a day old. The attempt count only shapes the backoff.
 */
const later = (row: ActionRow, time: number, retryAfterMs?: number) =>
  time - Date.parse(row.createdAt) >= EXPIRY_MS
    ? { state: 'failed' as const, reason: 'expired' }
    : {
        state: 'ready' as const,
        attempts: row.attempts + 1,
        dueAt:
          time +
          Math.max(
            retryAfterMs ?? 0,
            Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** Math.min(row.attempts, 5)),
          ),
      }

const short = (sha: string | undefined) =>
  sha && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha) ? `\`${sha.slice(0, 7)}\`` : 'the latest commit'

export function helpText(slug: string | undefined): string {
  const lines = [
    'Rook understands these commands in a pull request comment:',
    '',
    '- `/rook review` reviews the latest changes, even on the same commit.',
    '- `/rook full review` reviews every change from scratch.',
    '- `/rook pause` stops automatic reviews on this pull request.',
    '- `/rook resume` turns them back on and reviews the latest changes.',
    '- `/rook resolve` resolves the open threads Rook started here.',
    '- `/rook help` shows this list.',
    '',
  ]
  lines.push(
    slug && /^[a-z0-9][a-z0-9-]{0,38}$/i.test(slug)
      ? `You can write \`@${slug}\` instead of \`/rook\`. Only people with write access can use these commands.`
      : 'Only people with write access can use these commands.',
  )
  return lines.join('\n')
}

/** Rook's public reply to a command. Plain words, no model text, no private details. */
export function commandReply(reply: CommandReply, slug: string | undefined): string {
  switch (reply.outcome) {
    case 'queued':
      return reply.kind === 'full-review'
        ? `Rook queued a full review of ${short(reply.head)}. It starts from scratch and doesn’t reuse earlier results.`
        : `Rook queued a review of ${short(reply.head)}.`
    case 'no-provider':
      return 'Rook couldn’t start a review because no model is set up yet.'
    case 'paused':
      return `Automatic reviews are paused on this pull request. Comment \`/rook resume\` to turn them back on.${reply.posting ? ' A review that was already posting will still finish.' : ''}`
    case 'already-paused':
      return 'Automatic reviews are already paused on this pull request.'
    case 'resumed':
      return reply.head
        ? `Automatic reviews are back on. Rook queued a review of ${short(reply.head)}.`
        : 'Automatic reviews are back on. There’s nothing new to review right now.'
    case 'already-on':
      return 'Automatic reviews are already on for this pull request.'
    case 'help':
      return helpText(slug)
    default:
      return ''
  }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** The single reply after an explicit `resolve` settles, counted from what GitHub confirmed. */
export function resolveReply(target: ActionRow['target']): string {
  const threads = target?.threads ?? []
  const count = (state: string) => threads.filter((t) => t.state === state).length
  const resolved = count('resolved')
  const denied = count('denied')
  const unknown = count('unknown')
  const reopened = count('reopened')
  if (threads.length === 0) {
    return target?.incomplete
      ? 'Rook couldn’t list every thread on this pull request, so it didn’t resolve any. Check them on GitHub.'
      : 'There are no open Rook threads on this pull request.'
  }
  const parts = [`Rook resolved ${plural(resolved, 'thread', 'threads')}.`]
  if (denied) {
    parts.push(
      `GitHub didn’t let Rook resolve ${plural(denied, 'thread', 'threads')}, so ${denied === 1 ? 'it stays' : 'they stay'} open.`,
    )
  }
  if (reopened) {
    parts.push(
      `${plural(reopened, 'thread', 'threads')} ${reopened === 1 ? 'stays' : 'stay'} open because someone reopened ${reopened === 1 ? 'it' : 'them'} after Rook resolved ${reopened === 1 ? 'it' : 'them'}.`,
    )
  }
  if (unknown) {
    parts.push(
      `Rook couldn’t confirm ${plural(unknown, 'thread', 'threads')}. Check ${unknown === 1 ? 'it' : 'them'} on GitHub.`,
    )
  }
  if (target?.incomplete) {
    parts.push('There may be more threads Rook couldn’t list.')
  }
  return parts.join(' ')
}

type Connection = HostConfig & { driver: HostDriver }

/** Where an action may still write: the same connection, installation and publishing repository. */
export function mayWrite(
  row: ActionRow,
  repo: Repository | undefined,
  config: Connection,
): repo is Repository {
  return (
    !!repo &&
    repo.enabled &&
    repo.publish &&
    row.connection === connectionKey(config) &&
    ownsRepository(config, row.repositoryId) &&
    (repo.installationId ?? null) === row.installationId
  )
}

const normalized = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

/** One finding across pushes: its file and title, whatever line it moved to. */
export const titleKey = (f: { path: string; title: string }) => `${f.path}\0${normalized(f.title)}`

/** The same finding title, as GitHub's fingerprint compares it. */
export const sameTitle = (a: string, b: string) => normalized(a) === normalized(b)

/** Rook's reply in a thread whose fix it verified. A full commit ID links to that commit. */
export function addressedReply(path: string, line: number, head: string): string {
  const where = /^[^`\r\n]{1,200}$/.test(path) ? `\`${path}\` line ${line}` : `line ${line}`
  return `Rook verified the fix in ${where} at ${head}.`
}

/**
 * One bounded worker for Rook's own replies and thread changes. No network I/O inside a DB
 * transaction. Each write is marked `sending` right before it goes out, so a crash or a lost
 * answer leads to a lookup, never to a second write.
 */
export function actionPump<E>(
  store: Store,
  connection: Effect.Effect<Connection | undefined, E>,
  log: Logger,
) {
  const mutex = Semaphore.makeUnsafe(1)
  type Step = Pick<ActionRow, 'state' | 'step'>
  type Delivery = Parameters<NonNullable<HostDriver['comment']>>[3]

  /**
   * Run one guarded write. Its intent is committed right before the request goes out. A failure
   * before that point wrote nothing, so it is retried later. Only a failure after it is looked up.
   */
  const write = (row: ActionRow, send: (delivery: Delivery) => Promise<WriteReceipt>) => {
    let intended = row.state === 'sending'
    return Effect.tryPromise(() =>
      send({
        reconcileOnly: row.state === 'sending',
        beforeWrite: async () => {
          // Lookups count from here. Retries before this are bounded by the action's age.
          intended = await Effect.runPromise(
            store.advanceAction(row.id, row, { state: 'sending', attempts: 0 }),
          )
          return intended
        },
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.succeed<WriteReceipt>(
          intended ? { status: 'missing' } : { status: 'retry', ...retryOf(error) },
        ),
      ),
    )
  }

  /** Record what one write did. `next` is where a confirmed write moves the row. */
  const settle = (id: string, receipt: WriteReceipt, time: number, next: Step) =>
    Effect.gen(function* () {
      const row = yield* store.action(id)
      if (!row) {
        return false
      }
      switch (receipt.status) {
        case 'sent':
          return yield* store.advanceAction(row.id, row, {
            ...next,
            remoteId: row.remoteId ?? receipt.remoteId,
            attempts: 0,
            dueAt: 0,
          })
        case 'stale':
          // Someone resolved it already. Rook leaves it as it is and doesn't claim it.
          return yield* store.advanceAction(
            row.id,
            row,
            receipt.reason === 'resolved'
              ? { state: 'done', step: 'done', reason: 'already-resolved' }
              : receipt.reason === 'not-allowed'
                ? { state: 'failed', reason: 'denied' }
                : { state: 'skipped', reason: receipt.reason ?? 'stale' },
          )
        case 'denied':
          return yield* store.advanceAction(row.id, row, { state: 'failed', reason: 'denied' })
        case 'retry':
          // Nothing was written. Try again later.
          return yield* store.advanceAction(row.id, row, later(row, time, receipt.retryAfterMs))
        case 'missing':
          if (row.state !== 'sending') {
            // Nothing went out, GitHub just didn't answer. Try again later.
            return yield* store.advanceAction(row.id, row, later(row, time))
          }
          // Never repeat the write. After a few lookups, say Rook couldn't confirm it.
          return yield* store.advanceAction(
            row.id,
            row,
            row.attempts >= MAX_LOOKUPS
              ? { state: 'uncertain', reason: 'unconfirmed' }
              : { attempts: row.attempts + 1, dueAt: time + LOOKUP_MS * row.attempts },
          )
      }
    })

  /** Post the row's own reply text as a PR conversation comment. */
  const reply = (row: ActionRow, config: Connection, repo: Repository, time: number) =>
    Effect.gen(function* () {
      const comment = config.driver.comment
      if (!comment || !row.body) {
        return yield* store.advanceAction(row.id, row, { state: 'skipped', reason: 'unsupported' })
      }
      const body = row.body
      const receipt = yield* write(row, (delivery) =>
        comment(config, repo, { number: row.number, key: row.id, body }, delivery),
      )
      return yield* settle(row.id, receipt, time, { state: 'done', step: 'done' })
    })

  /** Reply where the fix was verified, then resolve. Only for a thread Rook started. */
  const address = (row: ActionRow, config: Connection, repo: Repository, time: number) =>
    Effect.gen(function* () {
      const { findingThreads, replyInThread, resolveThread } = config.driver
      const review = row.reviewId ? yield* store.reviewRow(row.reviewId) : undefined
      const target = row.target ?? {}
      if (!findingThreads || !replyInThread || !resolveThread || !review || !row.body) {
        return yield* store.advanceAction(
          row.id,
          row,
          row.state === 'sending'
            ? { state: 'uncertain', reason: 'unconfirmed' }
            : { state: 'skipped', reason: 'unsupported' },
        )
      }
      if (row.state === 'ready') {
        // Decided again right before each write: newest run, switch on, not paused.
        const stop =
          repo.resolveAddressed === false
            ? 'off'
            : (yield* store.paused(row.repositoryId, row.number))
              ? 'paused'
              : (yield* store.newerReviewExists(review))
                ? 'stale'
                : undefined
        if (stop) {
          return yield* store.advanceAction(row.id, row, { state: 'skipped', reason: stop })
        }
      }
      let thread = { threadId: target.threadId, rootId: target.rootId }
      if (!thread.threadId || !thread.rootId) {
        const found = yield* Effect.tryPromise(() => findingThreads(config, repo, row.number)).pipe(
          Effect.result,
        )
        if (found._tag === 'Failure') {
          return yield* settle(row.id, { status: 'retry', ...retryOf(found.failure) }, time, row)
        }
        const matches = found.success.threads.filter((t) => t.fingerprint === target.fingerprint)
        if (matches.length !== 1) {
          return yield* store.advanceAction(row.id, row, { state: 'skipped', reason: 'unmatched' })
        }
        const [match] = matches
        if (match.resolved) {
          return yield* store.advanceAction(row.id, row, {
            state: 'done',
            step: 'done',
            reason: 'already-resolved',
          })
        }
        thread = { threadId: match.id, rootId: match.rootId }
        yield* store.advanceAction(row.id, row, { target: { ...target, ...thread } })
      }
      if (!thread.threadId || !thread.rootId) {
        return false
      }
      // Rook resolved this thread before and it is open again, so a person reopened it.
      if (
        row.state === 'ready' &&
        (yield* store.rookResolvedThreads(row.repositoryId, row.number, row.id)).has(
          thread.threadId,
        )
      ) {
        return yield* store.advanceAction(row.id, row, { state: 'skipped', reason: 'reopened' })
      }
      if (row.state === 'ready' && row.step === 'reply' && row.headSha) {
        // Rook already told a person here that this commit fixes it. Resolve without repeating it.
        const answered = yield* store.fixedAnswer({
          repositoryId: row.repositoryId,
          number: row.number,
          threadId: thread.threadId,
          headSha: row.headSha,
        })
        if (answered) {
          return yield* store.advanceAction(row.id, row, {
            step: 'resolve',
            remoteId: answered.remoteId,
          })
        }
      }
      const guard = {
        number: row.number,
        threadId: thread.threadId,
        rootId: thread.rootId,
        ...(row.headSha ? { headSha: row.headSha } : null),
        quietSince: review.createdAt,
        respectReopen: true,
        key: row.id,
      }
      const body = row.body
      if (row.step === 'reply') {
        const receipt = yield* write(row, (delivery) =>
          replyInThread(config, repo, guard, body, delivery),
        )
        // A confirmed reply survives whatever happens to the resolve step.
        return yield* settle(row.id, receipt, time, { state: 'ready', step: 'resolve' })
      }
      const receipt = yield* write(row, (delivery) => resolveThread(config, repo, guard, delivery))
      return yield* settle(row.id, receipt, time, { state: 'done', step: 'done' })
    })

  /** Rook's answer to a person in one of its finding threads. Written once, never repeated. */
  const answer = (row: ActionRow, config: Connection, repo: Repository, time: number) =>
    Effect.gen(function* () {
      const { replyInThread } = config.driver
      const target = row.target ?? {}
      if (!replyInThread || !row.body || !target.threadId || !target.rootId) {
        return yield* store.advanceAction(
          row.id,
          row,
          row.state === 'sending'
            ? { state: 'uncertain', reason: 'unconfirmed' }
            : { state: 'skipped', reason: 'unsupported' },
        )
      }
      if (row.state === 'ready' && repo.replyInThreads === false) {
        return yield* store.advanceAction(row.id, row, { state: 'skipped', reason: 'off' })
      }
      const guard = {
        number: row.number,
        threadId: target.threadId,
        rootId: target.rootId,
        key: row.id,
        marker: 'answer' as const,
        // Never present an answer as current code once the pull request moved on.
        ...(row.headSha ? { headSha: row.headSha } : null),
      }
      const body = row.body
      const receipt = yield* write(row, (delivery) =>
        replyInThread(config, repo, guard, body, delivery),
      )
      if (receipt.status === 'stale') {
        // Closed, resolved or gone meanwhile. The answer stays unsent.
        return yield* store.advanceAction(row.id, row, {
          state: 'skipped',
          reason: receipt.reason ?? 'stale',
        })
      }
      return yield* settle(row.id, receipt, time, { state: 'done', step: 'done' })
    })

  /** `resolve` from a maintainer: every open Rook thread found when the request came in. */
  const resolveAll = (row: ActionRow, config: Connection, repo: Repository, time: number) =>
    Effect.gen(function* () {
      const { findingThreads, resolveThread } = config.driver
      const target = row.target ?? {}
      if (!findingThreads || !resolveThread) {
        return yield* store.advanceAction(row.id, row, { state: 'skipped', reason: 'unsupported' })
      }
      if (row.step === 'discover') {
        const found = yield* Effect.tryPromise(() => findingThreads(config, repo, row.number)).pipe(
          Effect.result,
        )
        if (found._tag === 'Failure') {
          return yield* settle(row.id, { status: 'retry', ...retryOf(found.failure) }, time, row)
        }
        const asked = Date.parse(target.requestedAt ?? '')
        const before = yield* store.rookResolvedThreads(row.repositoryId, row.number, row.id)
        const threads = found.success.threads
          .filter((t) => !t.resolved && !(Date.parse(t.createdAt) > asked))
          .map((t) => ({
            threadId: t.id,
            rootId: t.rootId,
            // A person reopened what Rook resolved. That decision stands.
            state: before.has(t.id) ? ('reopened' as const) : ('pending' as const),
          }))
        // The list is fixed now. A retry never adds threads.
        return yield* store.advanceAction(row.id, row, {
          step: 'resolve',
          attempts: 0,
          target: { ...target, threads, ...(found.success.complete ? null : { incomplete: true }) },
        })
      }
      const threads = target.threads ?? []
      const next = threads.find((t) => t.state === 'pending' || t.state === 'sending')
      if (!next) {
        return yield* store.advanceAction(row.id, row, {
          step: 'reply',
          body: resolveReply(target),
        })
      }
      const save = (state: (typeof threads)[number]['state']) =>
        store.advanceAction(row.id, row, {
          // Lookups of a resolve that may have gone out count from here.
          ...(state === 'sending' ? { attempts: 0 } : null),
          target: {
            ...target,
            threads: threads.map((t) => (t.threadId === next.threadId ? { ...t, state } : t)),
          },
        })
      let intended = next.state === 'sending'
      const receipt = yield* Effect.tryPromise(() =>
        resolveThread(
          config,
          repo,
          { number: row.number, threadId: next.threadId, rootId: next.rootId, key: row.id },
          {
            reconcileOnly: next.state === 'sending',
            beforeWrite: async () => {
              intended = await Effect.runPromise(save('sending'))
              return intended
            },
          },
        ),
      ).pipe(
        // Before the intent was saved nothing was sent, so it is retried, never looked up.
        Effect.catch((error) =>
          Effect.succeed<WriteReceipt>(
            intended ? { status: 'missing' } : { status: 'retry', ...retryOf(error) },
          ),
        ),
      )
      const fresh = (yield* store.action(row.id)) ?? row
      const freshTarget = fresh.target ?? target
      const mark = (state: (typeof threads)[number]['state']) =>
        store.advanceAction(row.id, fresh, {
          attempts: 0,
          target: {
            ...freshTarget,
            threads: (freshTarget.threads ?? threads).map((t) =>
              t.threadId === next.threadId ? { ...t, state } : t,
            ),
          },
        })
      switch (receipt.status) {
        case 'sent':
          return yield* mark('resolved')
        case 'denied':
          return yield* mark('denied')
        case 'stale':
          if (receipt.reason === 'closed' || receipt.reason === 'moved') {
            return yield* store.advanceAction(row.id, fresh, { state: 'skipped', reason: 'stale' })
          }
          return yield* mark(
            receipt.reason === 'not-allowed'
              ? 'denied'
              : receipt.reason === 'resolved' || receipt.reason === 'missing'
                ? 'already'
                : 'unknown',
          )
        case 'retry':
          // Nothing went out, so this thread is due again, not only looked up.
          return yield* store.advanceAction(row.id, fresh, {
            ...later(fresh, time, receipt.retryAfterMs),
            target: {
              ...freshTarget,
              threads: (freshTarget.threads ?? threads).map((t) =>
                t.threadId === next.threadId ? { ...t, state: 'pending' as const } : t,
              ),
            },
          })
        case 'missing': {
          // A resolve that may have gone out is only looked up again, then counted as
          // unconfirmed. It is never sent twice.
          const sent =
            (freshTarget.threads ?? threads).find((t) => t.threadId === next.threadId)?.state ===
            'sending'
          if (!sent) {
            return yield* store.advanceAction(row.id, fresh, later(fresh, time))
          }
          if (fresh.attempts >= MAX_LOOKUPS) {
            return yield* mark('unknown')
          }
          return yield* store.advanceAction(row.id, fresh, {
            attempts: fresh.attempts + 1,
            dueAt: time + LOOKUP_MS,
          })
        }
      }
    })

  const run = (id: string, time: number) =>
    Effect.gen(function* () {
      const row = yield* store.action(id)
      if (!row || (row.state !== 'ready' && row.state !== 'sending')) {
        return
      }
      const config = yield* connection
      const repo = yield* store.repository(row.repositoryId)
      if (!config || !mayWrite(row, repo, config)) {
        // A write that may have gone out stays a question, not a failure.
        yield* store.advanceAction(
          row.id,
          row,
          row.state === 'sending'
            ? { state: 'uncertain', reason: 'unconfirmed' }
            : { state: 'skipped', reason: 'stale' },
        )
        return
      }
      if (row.kind === 'address') {
        yield* address(row, config, repo, time)
      } else if (row.kind === 'answer') {
        yield* answer(row, config, repo, time)
      } else if (row.step === 'reply') {
        yield* reply(row, config, repo, time)
      } else if (row.kind === 'resolve') {
        yield* resolveAll(row, config, repo, time)
      } else {
        yield* store.advanceAction(row.id, row, { state: 'skipped', reason: 'unsupported' })
      }
    }).pipe(
      Effect.catchCause(() =>
        Effect.sync(() => log('warn', 'Could not finish a reply on GitHub. Will check again.')),
      ),
    )

  const flush = (time = Date.now()) =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        const ids = yield* store.dueActions(time)
        for (const id of ids) {
          yield* run(id, time)
        }
        return ids.length
      }),
    )
  return { flush }
}
