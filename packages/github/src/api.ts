import type { PullRequest, PullStatus, Publication, Repository, Review } from '@rook/core'
import { commands } from './commands'
import { Context, defaultDeps } from './context'
import type { Deps } from './context'
import { publish } from './publish'
import type { SignDescription } from './description'
import type { OneTimeApproval } from './publish'
import { publication } from './render'
import { connect, pulls, pullStatus, repositories } from './repos'
import { withSnapshot } from './snapshot'
import type { AppConfig } from './validate'

export interface GitHubApi {
  connect(config: AppConfig, fresh?: boolean): Promise<{ slug: string }>
  repositories(config: AppConfig): Promise<Array<Repository>>
  pulls(config: AppConfig, repo: Repository): Promise<Array<PullRequest>>
  pullStatus(config: AppConfig, repo: Repository, number: number): Promise<PullStatus>
  withSnapshot<T>(
    config: AppConfig,
    repo: Repository,
    pr: PullRequest,
    signal: AbortSignal,
    run: (cwd: string) => Promise<T>,
  ): Promise<T>
  publication(review: Review, descriptionSummary?: boolean): Publication
  publish(
    config: AppConfig,
    repo: Repository,
    review: Review,
    signDescription?: SignDescription,
  ): Promise<void>
  publishOnce(
    config: AppConfig,
    repo: Repository,
    review: Review,
    approval: OneTimeApproval,
  ): Promise<void>
  commands(
    config: AppConfig,
    repo: Repository,
    since: string,
  ): Promise<Array<{ id: string; number: number; createdAt: string }>>
}

/**
 * Build the GitHub operations. Each instance has its own client cache, ETag cache, rate-limit
 * state and publication locks. `overrides` exist for tests (fake transport, fake git, clocks).
 */
export function createGitHub(overrides: Partial<Deps> = {}): GitHubApi {
  const ctx = new Context({ ...defaultDeps(), ...overrides })
  return {
    connect: (config, fresh) => connect(ctx, config, fresh),
    repositories: (config) => repositories(ctx, config),
    pulls: (config, repo) => pulls(ctx, config, repo),
    pullStatus: (config, repo, number) => pullStatus(ctx, config, repo, number),
    withSnapshot: (config, repo, pr, signal, run) =>
      withSnapshot(ctx, config, repo, pr, signal, run),
    publication,
    publish: (config, repo, review, signDescription) =>
      publish(ctx, config, repo, review, undefined, signDescription),
    publishOnce: (config, repo, review, approval) => publish(ctx, config, repo, review, approval),
    commands: (config, repo, since) => commands(ctx, config, repo, since),
  }
}
