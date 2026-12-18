import type { CodeHost } from '@rook/core'
import { commands } from './commands'
import { threadMessages, threadReplies } from './conversations'
import { Context, defaultDeps } from './context'
import type { Deps } from './context'
import { reportProgress } from './progress'
import { publish } from './publish'
import { publication } from './render'
import { comment } from './replies'
import { findingThreads, replyInThread, resolveThread } from './threads'
import { connect, pullDescription, pulls, pullStatus, repositories } from './repos'
import { reviewConfig } from './review-config'
import { withSnapshot } from './snapshot'
import { completeRegistration, configureWebhook, verifyWebhook } from './webhook'
import type { AppConfig } from './validate'

/** The GitHub implementation of the shared server port. */
export type GitHubApi = CodeHost<AppConfig> &
  Required<
    Pick<
      CodeHost<AppConfig>,
      | 'configureWebhook'
      | 'verifyWebhook'
      | 'completeRegistration'
      | 'comment'
      | 'pullDescription'
      | 'findingThreads'
      | 'replyInThread'
      | 'resolveThread'
      | 'threadReplies'
      | 'threadMessages'
    >
  >

/**
 * Build the GitHub operations. Each instance has its own client cache, ETag cache, rate-limit
 * state and publication locks. `overrides` exist for tests (fake transport, fake git, clocks).
 */
export function createGitHub(overrides: Partial<Deps> = {}): GitHubApi {
  const ctx = new Context({ ...defaultDeps(), ...overrides })
  return {
    connect: (config, fresh) => connect(ctx, config, fresh),
    repositories: (config) => repositories(ctx, config),
    reviewConfig: (config, repo, baseSha) => reviewConfig(ctx, config, repo, baseSha),
    pulls: (config, repo) => pulls(ctx, config, repo),
    pullStatus: (config, repo, number) => pullStatus(ctx, config, repo, number),
    pullDescription: (config, repo, number) => pullDescription(ctx, config, repo, number),
    withSnapshot: (config, repo, pr, signal, run) =>
      withSnapshot(ctx, config, repo, pr, signal, run),
    publication,
    publish: (config, repo, review, signDescription, canCreateSummary) =>
      publish(ctx, config, repo, review, undefined, signDescription, canCreateSummary),
    publishOnce: async (config, repo, review, approval) => {
      await publish(ctx, config, repo, review, approval)
    },
    commands: (config, repo, since) => commands(ctx, config, repo, since),
    comment: (config, repo, write, delivery) => comment(ctx, config, repo, write, delivery),
    findingThreads: (config, repo, number) => findingThreads(ctx, config, repo, number),
    replyInThread: (config, repo, guard, body, delivery) =>
      replyInThread(ctx, config, repo, guard, body, delivery),
    resolveThread: (config, repo, guard, delivery) =>
      resolveThread(ctx, config, repo, guard, delivery),
    threadReplies: (config, repo, since) => threadReplies(ctx, config, repo, since),
    threadMessages: (config, repo, number, rootId, replyId) =>
      threadMessages(ctx, config, repo, number, rootId, replyId),
    reportProgress: (config, repo, channel, progress, delivery) =>
      reportProgress(ctx, config, repo, channel, progress, delivery),
    configureWebhook: (config, hook) => configureWebhook(ctx, config, hook),
    verifyWebhook,
    completeRegistration: (code) => completeRegistration(ctx, code),
  }
}
