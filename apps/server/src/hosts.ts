import { createHash } from 'node:crypto'
import type { CodeHost, Repository, PullRequest, PullStatus } from '@rook/core'

/** An operator installs a driver for an exact, trusted instance. User input never
 * supplies a destination to fetch, or selects another server for existing keys. */
export interface HostIdentity {
  provider: string
  origin: string
  account: string
}
export interface HostConfig extends HostIdentity {
  credential: string
}
export interface HostDriver extends CodeHost<HostConfig> {
  provider: string
  origin: string
  validate: (config: HostConfig) => string | undefined
}
export const githubInstance = { provider: 'github', origin: 'https://github.com' }
export const sameInstance = (
  a: Pick<HostIdentity, 'provider' | 'origin'>,
  b: Pick<HostIdentity, 'provider' | 'origin'>,
) => a.provider === b.provider && a.origin === b.origin
export const connectionKey = (host: HostIdentity) =>
  JSON.stringify([host.provider, host.origin, host.account])
export const credentialKey = (host: HostIdentity) =>
  sameInstance(host, githubInstance)
    ? `github:${host.account}:privateKey`
    : `host:${connectionKey(host)}`

// Keep GitHub IDs stable across upgrades. Other instances are namespaced before
// reaching storage, including command dedup, PR history and automatic baselines.
const prefix = (c: HostIdentity) =>
  sameInstance(c, githubInstance)
    ? ''
    : `h_${createHash('sha256').update(connectionKey(c)).digest('hex')}:`
export const ownsRepository = (c: HostIdentity, id: string) =>
  sameInstance(c, githubInstance) ? /^\d+$/.test(id) : id.startsWith(prefix(c))

const local = (input: HostConfig, repo: Repository) => {
  if (!ownsRepository(input, repo.id)) {
    throw new Error('Repository belongs to another code host')
  }
  return { ...repo, id: repo.id.slice(prefix(input).length) }
}

/** Translate credentials once per operation, and convert our scoped IDs back
 * to provider-native IDs only after validating their originating instance. */
export function defineHost<C>(
  definition: Pick<HostDriver, 'provider' | 'origin' | 'validate'>,
  native: CodeHost<C>,
  credentials: (input: HostConfig) => C,
): HostDriver {
  const config = (input: HostConfig) => {
    if (!sameInstance(definition, input)) {
      throw new Error('Code host instance changed')
    }
    return credentials(input)
  }
  // Numeric portrait IDs currently resolve through GitHub’s CDN only. Never
  // send another provider's user identifiers to that origin.
  const portrait = <T extends PullRequest | PullStatus>(pr: T): T => {
    if (sameInstance(definition, githubInstance)) {
      return pr
    }
    const copy = { ...pr }
    delete copy.authorId
    return copy
  }
  return {
    ...definition,
    connect: (c, fresh) => native.connect(config(c), fresh),
    repositories: async (c) =>
      (await native.repositories(config(c))).map((repo) => {
        const id = prefix(c) + repo.id
        if (!repo.id || id.length > 200 || !ownsRepository(c, id)) {
          throw new Error('Invalid repository identity')
        }
        return { ...repo, id }
      }),
    reviewConfig: async (c, r, baseSha) => native.reviewConfig?.(config(c), local(c, r), baseSha),
    pulls: async (c, r) => (await native.pulls(config(c), local(c, r))).map(portrait),
    pullStatus: async (c, r, n) => portrait(await native.pullStatus(config(c), local(c, r), n)),
    withSnapshot: (c, r, pr, signal, run) =>
      native.withSnapshot(config(c), local(c, r), pr, signal, run),
    publication: (review, descriptionSummary) => native.publication(review, descriptionSummary),
    publish: (c, r, review, sign, canCreateSummary) =>
      native.publish(config(c), local(c, r), review, sign, canCreateSummary),
    publishOnce: (c, r, review, approval) =>
      native.publishOnce(config(c), local(c, r), review, approval),
    reportProgress: (c, r, channel, progress, delivery) =>
      native.reportProgress(config(c), local(c, r), channel, progress, delivery),
    commands: async (c, r, since) =>
      (await native.commands(config(c), local(c, r), since)).map((command) => ({
        ...command,
        id: prefix(c) + command.id,
      })),
  }
}

export function githubHost(native: CodeHost<{ appId: string; privateKey: string }>) {
  return defineHost(
    {
      ...githubInstance,
      validate: ({ account, credential }) => {
        if (!/^\d{1,12}$/.test(account)) {
          return 'App ID must be numeric'
        }
        if (
          credential.length > 16_384 ||
          !/^-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----$/.test(
            credential,
          )
        ) {
          return 'Private key must be the PEM file downloaded from GitHub'
        }
        return undefined
      },
    },
    native,
    (c) => ({ appId: c.account, privateKey: c.credential }),
  )
}
