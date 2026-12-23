// Answers in Rook's own review threads. The poller admits a reply once, a single worker answers it
// with the read-only reviewer under a small budget, and the reply goes out through the durable
// outbox. Model text never reaches GitHub without escaping, and never decides anything else.
import { answerBody } from '@rook/github'
import { learningNeedsApproval } from '@rook/core'
import type { Finding, Repository, ReviewResult } from '@rook/core'
import { Effect } from 'effect'
import type { HostConfig, HostDriver } from './hosts'
import { connectionKey } from './hosts'
import type { LearningState } from './db/schema'
import type { ReplyRow } from './db/replies'
import type { PostedFinding } from './db/schema'
import type { Store } from './db/store'
import { sameTitle } from './host-actions'
import type { Engines, ModelConfig } from './ports'

/** Rook's own words after an answer that saved a learning. */
export function learningNote(
  saved: LearningState | undefined,
  held?: 'withheld' | 'suppresses',
): string | undefined {
  switch (saved) {
    case 'active':
      return 'Rook saved this as a learning for future reviews of this repository.'
    case 'pending':
      return held === 'withheld'
        ? 'Rook saved this as a learning. Someone without write access also wrote in this thread, so it applies to reviews only once someone approves it in Rook.'
        : held === 'suppresses'
          ? 'Rook saved this as a learning. It asks Rook to stop reporting a kind of problem, so it applies to reviews only once someone approves it in Rook.'
          : 'Rook saved this as a learning. It applies to reviews once someone approves it in Rook.'
    default:
      return undefined
  }
}

/** What Rook says when it couldn't finish an answer. No details from the provider. */
export const REPLY_FAILED =
  'Rook couldn’t finish checking this question. Please ask again in a little while.'

/** Stops that are Rook's own settings, not a hiccup. Rook stays quiet about those. */
const QUIET_STOPS = new Set(['excluded', 'policy'])

/** Remove known secrets and anything that looks like a key or token from model text. */
export function redactSecrets(text: string, secrets: ReadonlyArray<string | undefined>): string {
  let out = text
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join('[redacted]')
    }
  }
  return out
    .replaceAll(/-----BEGIN [^-]+-----[\s\S]*?(-----END [^-]+-----|$)/g, '[redacted]')
    .replaceAll(
      /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[abpr]-[A-Za-z0-9-]{10,})\b/g,
      '[redacted]',
    )
}

/**
 * The finding a thread belongs to, from what Rook stored when it posted it: the newest published
 * review whose inline comment carried this fingerprint.
 */
export function findingFor(
  published: ReadonlyArray<{
    inline: Array<PostedFinding> | null
    result: ReviewResult | null
  }>,
  fingerprint: string,
): Finding | undefined {
  for (const review of published) {
    const posted = review.inline?.find((p) => p.fingerprint === fingerprint)
    if (!posted) {
      continue
    }
    // The line, when recorded, pins the exact finding. Older rows fall back to path and title.
    const match = review.result?.findings.find(
      (f) =>
        f.path === posted.path &&
        sameTitle(f.title, posted.title) &&
        (posted.line === undefined || f.line === posted.line),
    )
    if (match) {
      return match
    }
  }
  return undefined
}

type Connection = HostConfig & { driver: HostDriver }

export interface ReplyWorkerDeps {
  store: Store
  engines: Engines
  connection: Effect.Effect<Connection | undefined, unknown>
  modelFor: (providerId: string) => Effect.Effect<ModelConfig | undefined, unknown>
}

/** Answer one claimed reply. Every path ends in `finishReply`, which writes at most once. */
export const answerReply = (deps: ReplyWorkerDeps, row: ReplyRow) =>
  Effect.gen(function* () {
    const { store, engines } = deps
    const settle = (outcome: Parameters<Store['finishReply']>[1]) =>
      store.finishReply(row.id, outcome)
    const skip = (reason: string) => settle({ state: 'skipped', reason, body: () => undefined })
    const config = yield* deps.connection
    const repo: Repository | undefined = yield* store.repository(row.repositoryId)
    if (
      !config ||
      !repo?.enabled ||
      !repo.publish ||
      repo.replyInThreads === false ||
      connectionKey(config) !== row.connection ||
      (repo.installationId ?? null) !== row.installationId
    ) {
      return yield* skip('off')
    }
    const { threadMessages, findingThreads, replyInThread } = config.driver
    if (!threadMessages || !findingThreads || !replyInThread) {
      return yield* skip('unsupported')
    }
    // A comment can't stand in for consent to send fork or draft code to a model.
    if (row.pr.fork || row.pr.draft) {
      return yield* skip('ineligible')
    }
    const finding = findingFor(
      yield* store.publishedFindings(row.repositoryId, row.number),
      row.fingerprint,
    )
    if (!finding) {
      return yield* skip('unmatched')
    }
    const thread = yield* Effect.tryPromise(() =>
      threadMessages(config, repo, row.number, row.rootId, row.id),
    ).pipe(Effect.option)
    if (thread._tag === 'None') {
      return yield* skip('unavailable')
    }
    if (!thread.value) {
      return yield* skip('gone')
    }
    const listed = yield* Effect.tryPromise(() => findingThreads(config, repo, row.number)).pipe(
      Effect.option,
    )
    const live =
      listed._tag === 'Some' ? listed.value.threads.find((t) => t.rootId === row.rootId) : undefined
    if (listed._tag === 'None') {
      return yield* skip('unavailable')
    }
    if (!live || live.fingerprint !== row.fingerprint) {
      return yield* skip('unmatched')
    }
    if (live.resolved) {
      return yield* skip('resolved')
    }
    yield* store.setReplyThread(row.id, live.id)
    const model = row.providerId ? yield* deps.modelFor(row.providerId) : undefined
    if (!model) {
      return yield* skip('no-provider')
    }
    const { messages, withheld } = thread.value
    // Decided again right before the model runs: still open, not a draft or fork, and at which
    // head. A push since the reply means Rook reads the new code and says which commit it read.
    const open = yield* Effect.tryPromise(() => config.driver.pulls(config, repo)).pipe(
      Effect.option,
    )
    if (open._tag === 'None') {
      return yield* skip('unavailable')
    }
    const current = open.value.find((p) => p.number === row.number)
    if (!current) {
      return yield* skip('closed')
    }
    if (current.fork || current.draft) {
      return yield* skip('ineligible')
    }
    const { description: _description, ...pr } = current
    const moved = pr.headSha !== row.pr.headSha
    const result = yield* Effect.tryPromise({
      try: (signal) =>
        config.driver.withSnapshot(config, repo, pr, signal, (cwd) =>
          Effect.runPromise(
            engines.reviewer.answer({
              cwd,
              base: pr.baseSha,
              head: pr.headSha,
              model,
              pathFilters: [...(repo.pathFilters ?? [])],
              finding: {
                path: finding.path,
                line: finding.line,
                title: finding.title,
                severity: finding.severity,
                explanation: finding.explanation,
                failureScenario: finding.failureScenario,
              },
              thread: messages.map((m) => ({ rook: m.rook, login: m.login, text: m.text })),
            }),
            { signal },
          ),
        ),
      catch: () => 'snapshot',
    }).pipe(Effect.result)
    const secrets = [config.credential, model.apiKey]
    if (result._tag === 'Failure') {
      return yield* settle({ state: 'failed', reason: 'snapshot', body: () => REPLY_FAILED })
    }
    const answer = result.success
    if (!answer.ok) {
      return yield* settle({
        state: 'failed',
        reason: answer.reason,
        usage: answer.usage,
        body: () => (QUIET_STOPS.has(answer.reason) ? undefined : REPLY_FAILED),
      })
    }
    const text = redactSecrets(answer.reply, secrets)
    const held =
      withheld > 0
        ? ('withheld' as const)
        : answer.learning && learningNeedsApproval(answer.learning.text, answer.learning.path)
          ? ('suppresses' as const)
          : undefined
    const learning =
      answer.learning && redactSecrets(answer.learning.text, secrets) === answer.learning.text
        ? answer.learning
        : undefined
    return yield* settle({
      state: 'answered',
      usage: answer.usage,
      ...(answer.fixed ? { fixed: true } : null),
      ...(learning ? { learning } : null),
      // Others wrote in this thread too, or the learning would hide a whole kind of problem. Their
      // words never reached the model, but a person checks the learning before any review uses it.
      ...(held ? { learningPending: true } : null),
      headSha: pr.headSha,
      body: (saved) =>
        answerBody(
          text,
          [
            moved ? `Rook checked the code at ${pr.headSha.slice(0, 7)}.` : undefined,
            learningNote(saved, held),
          ]
            .filter(Boolean)
            .join(' ') || undefined,
        ),
    })
  })
