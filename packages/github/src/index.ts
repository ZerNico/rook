import { createGitHub } from './api'
import type { GitHubApi } from './api'

export type { AppConfig } from './validate'
export { createGitHub } from './api'
export type { GitHubApi } from './api'
export {
  AmbiguousError,
  GitHubError,
  HttpError,
  IneligibleError,
  RateLimitError,
  StaleError,
  WriteError,
} from './errors'
export { isReviewCommand, parseCommand } from './commands'
export { addressees, answerBody } from './conversations'
export { CHECK_NAME } from './progress'
export { appManifest, verifyWebhook } from './webhook'
export type { ManifestOptions } from './webhook'

const github = createGitHub()

export const connect: GitHubApi['connect'] = (config, fresh) => github.connect(config, fresh)
export const repositories: GitHubApi['repositories'] = (config) => github.repositories(config)
export const pulls: GitHubApi['pulls'] = (config, repo) => github.pulls(config, repo)
export const pullStatus: GitHubApi['pullStatus'] = (config, repo, number) =>
  github.pullStatus(config, repo, number)
export const withSnapshot: GitHubApi['withSnapshot'] = (config, repo, pr, signal, run) =>
  github.withSnapshot(config, repo, pr, signal, run)
export const publication: GitHubApi['publication'] = (review, descriptionSummary) =>
  github.publication(review, descriptionSummary)
export const publish: GitHubApi['publish'] = (
  config,
  repo,
  review,
  signDescription,
  canCreateSummary,
) => github.publish(config, repo, review, signDescription, canCreateSummary)
export const publishOnce: GitHubApi['publishOnce'] = (config, repo, review, approval) =>
  github.publishOnce(config, repo, review, approval)
export const comment: GitHubApi['comment'] = (config, repo, write, delivery) =>
  github.comment(config, repo, write, delivery)
export const commands: GitHubApi['commands'] = (config, repo, since) =>
  github.commands(config, repo, since)
export const reportProgress: GitHubApi['reportProgress'] = (
  config,
  repo,
  channel,
  progress,
  delivery,
) => github.reportProgress(config, repo, channel, progress, delivery)
