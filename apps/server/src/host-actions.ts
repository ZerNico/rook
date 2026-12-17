import { Effect, Semaphore } from 'effect'
import type { Repository, WriteReceipt } from '@rook/core'
import { connectionKey, ownsRepository } from './hosts'
import type { HostConfig, HostDriver } from './hosts'
import type { ActionRow, CommandReply, Store } from './db/store'
import type { Logger } from './app'

/** Five lookups over roughly a quarter of an hour, then Rook stops guessing. */
const MAX_LOOKUPS = 5
const LOOKUP_MS = 60_000
/** A refused request for lack of rate budget waits at least this long. */
const RETRY_MS = 60_000
const MAX_RETRIES = 5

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

/**
 * One bounded worker for Rook's own replies and thread changes. No network I/O inside a DB
 * transaction. Each write is marked `sending` right before it goes out, so a crash or a lost
 * answer leads to a lookup, never to a second write.
 */
export function actionPump<E>(
  store: Store,
  connection: Effect.Effect<Connection | undefined, E>,
  log: Logger,
  extra: (
    row: ActionRow,
    config: Connection,
    repo: Repository,
    time: number,
  ) => Effect.Effect<boolean, unknown> = () => Effect.succeed(false),
) {
  const mutex = Semaphore.makeUnsafe(1)

  /** Post the row's reply text with its own key. Returns when the row moved on. */
  const reply = (row: ActionRow, config: Connection, repo: Repository, time: number) =>
    Effect.gen(function* () {
      const comment = config.driver.comment
      if (!comment || !row.body) {
        return yield* store.advanceAction(row.id, row, { state: 'skipped', reason: 'unsupported' })
      }
      const body = row.body
      const reconcileOnly = row.state === 'sending'
      const receipt: WriteReceipt = yield* Effect.tryPromise(() =>
        comment(
          config,
          repo,
          { number: row.number, key: row.id, body },
          {
            reconcileOnly,
            beforeWrite: () =>
              Effect.runPromise(
                store.advanceAction(row.id, row, { state: 'sending', attempts: 1 }),
              ),
          },
        ),
      ).pipe(Effect.catch(() => Effect.succeed<WriteReceipt>({ status: 'missing' })))
      const now = yield* store.action(row.id)
      if (!now) {
        return false
      }
      return yield* settleWrite(now, receipt, time, { state: 'done', step: 'done' })
    })

  /** Record what one write did. `next` is where a confirmed write moves the row. */
  const settleWrite = (
    row: ActionRow,
    receipt: WriteReceipt,
    time: number,
    next: { state: ActionRow['state']; step: ActionRow['step'] },
  ) =>
    Effect.gen(function* () {
      switch (receipt.status) {
        case 'sent':
          return yield* store.advanceAction(row.id, row, {
            ...next,
            remoteId: receipt.remoteId,
            attempts: 0,
            dueAt: 0,
          })
        case 'stale':
          return yield* store.advanceAction(row.id, row, { state: 'skipped', reason: 'stale' })
        case 'denied':
          return yield* store.advanceAction(row.id, row, { state: 'failed', reason: 'denied' })
        case 'retry':
          // Nothing was written. Try again later, a bounded number of times.
          return yield* store.advanceAction(
            row.id,
            row,
            row.attempts >= MAX_RETRIES
              ? { state: 'failed', reason: 'rate-limited' }
              : {
                  state: 'ready',
                  attempts: row.attempts + 1,
                  dueAt: time + Math.max(receipt.retryAfterMs ?? 0, RETRY_MS),
                },
          )
        case 'missing':
          if (row.state !== 'sending') {
            // Nothing went out, GitHub just didn't answer. Try again later, a few times.
            return yield* store.advanceAction(
              row.id,
              row,
              row.attempts >= MAX_RETRIES
                ? { state: 'failed', reason: 'unavailable' }
                : { attempts: row.attempts + 1, dueAt: time + LOOKUP_MS },
            )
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
      if (row.kind === 'ack' && row.step === 'reply') {
        yield* reply(row, config, repo, time)
        return
      }
      if (!(yield* extra(row, config, repo, time))) {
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
  return { flush, reply, settleWrite }
}
