import { Effect, Semaphore } from 'effect'
import { hasCompleteCoverage, verificationPending } from '@rook/core'
import type { HostProgress, ProgressChannel, Repository, ProgressReceipt } from '@rook/core'
import { connectionKey, ownsRepository } from './hosts'
import type { HostConfig, HostDriver } from './hosts'
import type { Store } from './db/store'
import type { Logger } from './app'

type Row = NonNullable<Effect.Success<ReturnType<Store['progressRow']>>>
const interval = 20_000

function counter(json: string | null) {
  if (!json) {
    return undefined
  }
  const value: unknown = JSON.parse(json)
  if (!value || typeof value !== 'object' || !('completed' in value) || !('total' in value)) {
    return undefined
  }
  const { completed, total } = value
  if (
    typeof completed !== 'number' ||
    typeof total !== 'number' ||
    !Number.isSafeInteger(completed) ||
    !Number.isSafeInteger(total) ||
    completed < 0 ||
    total < 1 ||
    completed > total
  ) {
    return undefined
  }
  return { completed, total }
}

/** The host's terminal outcome. A review posted with a gap stays `incomplete`, never success. */
export function progressOutcome(
  row: Pick<Row, 'phase' | 'publication' | 'result'>,
): HostProgress['outcome'] {
  switch (row.phase) {
    case 'completed': {
      if (row.publication === 'ambiguous') {
        return 'failure'
      }
      if (!row.result || !hasCompleteCoverage(row.result)) {
        return 'incomplete'
      }
      if (row.result.findings.length) {
        return 'findings'
      }
      if (row.result.followUp?.findings.some((f) => f.status !== 'addressed')) {
        return 'unconfirmed'
      }
      return 'success'
    }
    case 'incomplete':
    case 'cancelled':
    case 'superseded':
      return row.phase
    case 'failed':
      return 'failure'
    default:
      return undefined
  }
}

// Deliberate allowlist: don't forward messages, user text, tool arguments,
// paths, diagnostics, author data, model output or operator URLs to the host.
function project(row: Row): HostProgress {
  const { number, headSha, baseSha, base, draft, fork } = row.pr
  const coverage = row.result?.coverage
  const files = coverage
    ? { completed: coverage.filesCompleted, total: coverage.filesPlanned }
    : counter(row.files)
  const verifications = counter(row.verification)
  const status = progressOutcome(row)
  return {
    runId: row.id,
    pr: { number, headSha, baseSha, base, draft, fork },
    phase: row.phase,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(files && files.total > 0 && files.completed <= files.total ? { files } : null),
    ...(verifications ? { verifications } : null),
    ...(status ? { outcome: status } : null),
    ...(status === 'incomplete' && verificationPending(row.result ?? undefined)
      ? { verificationPending: true }
      : null),
    ...(status === 'findings' || status === 'success'
      ? { findings: row.result?.findings.length }
      : null),
  }
}

function permitted(r: Row, repo: Repository | undefined, config: HostConfig): repo is Repository {
  return (
    !!repo &&
    repo.enabled &&
    repo.publish &&
    repo.fullName === r.repo &&
    r.delivery.connection === connectionKey(config) &&
    ownsRepository(config, r.repositoryId) &&
    (repo.installationId ?? null) === r.delivery.installationId &&
    !r.preview &&
    !r.parentId &&
    (r.trigger === 'automatic' || r.trigger === 'command') &&
    !r.pr.draft &&
    !r.pr.fork &&
    (r.delivery.channel === 'check'
      ? repo.progressChecks !== false
      : repo.progressComment !== false)
  )
}

/** A single bounded worker coalesces durable activity into public status changes.
 * No network I/O in review callbacks or DB transactions. Each channel advances
 * independently and POST intent survives an interrupted HTTP request. */
export function progressPump<E>(
  store: Store,
  connection: Effect.Effect<(HostConfig & { driver: HostDriver }) | undefined, E>,
  log: Logger,
) {
  const mutex = Semaphore.makeUnsafe(1)
  const send = (id: string, channel: ProgressChannel, time: number) =>
    Effect.gen(function* () {
      const row = yield* store.progressRow(id, channel)
      if (!row) {
        return
      }
      const config = yield* connection
      const repo = yield* store.repository(row.repositoryId)
      const end = store.endProgress(id, channel)
      if (!config || !permitted(row, repo, config)) {
        return yield* end
      }
      const progress = project(row)
      const { attempted, remoteId, failures, lastSent } = row.delivery
      // Final publication owns the walkthrough. Never announce a run after it ends.
      if (
        channel === 'comment' &&
        (row.publication === 'published' || (progress.outcome && !attempted && !remoteId))
      ) {
        return yield* end
      }
      if (
        (progress.outcome === 'cancelled' || progress.outcome === 'superseded') &&
        !attempted &&
        !remoteId
      ) {
        return yield* end
      }
      const signature = JSON.stringify([
        progress.phase,
        progress.files,
        progress.verifications,
        progress.outcome,
        progress.findings,
      ])
      const defer = store.deferProgress(id, channel, { dueAt: time + interval, failures: 0 })
      if (
        !progress.outcome &&
        (row.cancelRequested ||
          signature === lastSent ||
          (channel === 'comment' && row.phase === 'publishing'))
      ) {
        return yield* defer
      }
      let obsolete = false
      const canWrite = async () => {
        const valid = await Effect.runPromise(
          Effect.gen(function* () {
            const current = yield* store.progressRow(id, channel)
            const host = yield* store.hostConnection
            if (
              !current ||
              !host ||
              connectionKey(host) !== connectionKey(config) ||
              current.phase !== row.phase ||
              current.cancelRequested !== row.cancelRequested
            ) {
              return false
            }
            return permitted(current, yield* store.repository(row.repositoryId), config)
          }),
        )
        if (!valid) {
          obsolete = true
        }
        return valid
      }
      const beforeCreate = async () => {
        if (!(await canWrite())) {
          return false
        }
        if (
          channel === 'comment' &&
          (await Effect.runPromise(store.unresolvedComment(repo.id, row.pr.number)))
        ) {
          return false
        }
        return Effect.runPromise(store.beginProgressCreate(id, channel))
      }
      const result = yield* Effect.tryPromise(() =>
        config.driver.reportProgress(config, repo, channel, progress, {
          ...(remoteId ? { remoteId } : null),
          reconcileOnly: attempted && !remoteId,
          canWrite,
          beforeCreate,
        }),
      ).pipe(Effect.result)
      const receipt: ProgressReceipt =
        result._tag === 'Success' ? result.success : { status: 'retry' }
      // Tell the operator why no check appears. Only the connection identity is stored.
      if (channel === 'check' && (receipt.status === 'unsupported' || receipt.status === 'sent')) {
        yield* store.setChecksDenied(config, receipt.status === 'unsupported')
      }
      if (obsolete) {
        yield* store.deferProgress(id, channel, { dueAt: 0, failures: 0 })
        return
      }
      if (receipt.status === 'retry') {
        // A retry only reconciles uncertain creates. Keep terminal work durable during outages.
        if (failures === 0) {
          log(
            'warn',
            `Could not confirm the review progress update (${channel}). Will check again.`,
          )
        }
        yield* store.deferProgress(id, channel, {
          dueAt:
            time +
            Math.max(
              receipt.retryAfterMs ?? 0,
              Math.min(900_000, interval * 2 ** Math.min(6, failures)),
            ),
          ...(receipt.createRefused && !attempted && !remoteId
            ? { attempted: false as const }
            : null),
          failures: failures + 1,
        })
      } else if (receipt.status !== 'sent' || progress.outcome) {
        yield* end
      } else {
        yield* store.deferProgress(id, channel, {
          dueAt: time + interval,
          failures: 0,
          lastSent: signature,
          remoteId: receipt.remoteId,
        })
      }
    })
  return (time = Date.now()) =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        const rows = yield* store.dueProgress(time)
        for (const { delivery } of rows) {
          yield* send(delivery.reviewId, delivery.channel, time)
        }
        return rows.length
      }),
    )
}
