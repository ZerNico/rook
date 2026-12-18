import { createHash, randomBytes } from 'node:crypto'
import { appManifest } from '@rook/github'
import type {
  CodeHost,
  HostWrite,
  Repository,
  PullRequest,
  ThreadGuard,
  PullStatus,
  WebhookRequest,
  WebhookVerdict,
  WriteDelivery,
  WriteReceipt,
} from '@rook/core'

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
export interface HostDriver extends Omit<
  CodeHost<HostConfig>,
  'verifyWebhook' | 'completeRegistration'
> {
  provider: string
  origin: string
  validate: (config: HostConfig) => string | undefined
  /** Repository IDs in an accepted verdict are scoped to `host`, like every other ID. */
  verifyWebhook?: (host: HostIdentity, request: WebhookRequest, secret: string) => WebhookVerdict
  completeRegistration?: (
    code: string,
  ) => Promise<{ account: string; credential: string; slug: string; webhookSecret?: string }>
  /** A browser form that registers a new connection on the host and returns with a code. */
  registrationForm?: (options: RegistrationOptions) => { url: string; manifest: string }
}

export interface RegistrationOptions {
  origin: string
  redirectUrl: string
  hookUrl?: string
  posting: boolean
  /** An organization login, already validated. Omitted for the signed-in account. */
  owner?: string
  state: string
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
  /** The inverse of `credentials`, for registrations that return a new connection. */
  connection?: (native: C) => { account: string; credential: string },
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
    ...(native.pullDescription
      ? {
          pullDescription: (c: HostConfig, r: Repository, n: number) =>
            native.pullDescription?.(config(c), local(c, r), n) ?? Promise.resolve(undefined),
        }
      : null),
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
    ...(native.comment && {
      comment: async (
        c: HostConfig,
        r: Repository,
        write: HostWrite,
        delivery: WriteDelivery,
      ): Promise<WriteReceipt> => {
        if (!native.comment) {
          throw new Error('Replies are not supported')
        }
        return native.comment(config(c), local(c, r), write, delivery)
      },
    }),
    ...(native.findingThreads && {
      findingThreads: async (c: HostConfig, r: Repository, number: number) => {
        if (!native.findingThreads) {
          throw new Error('Threads are not supported')
        }
        return native.findingThreads(config(c), local(c, r), number)
      },
    }),
    ...(native.replyInThread && {
      replyInThread: async (
        c: HostConfig,
        r: Repository,
        guard: ThreadGuard,
        body: string,
        delivery: WriteDelivery,
      ): Promise<WriteReceipt> => {
        if (!native.replyInThread) {
          throw new Error('Threads are not supported')
        }
        return native.replyInThread(config(c), local(c, r), guard, body, delivery)
      },
    }),
    ...(native.resolveThread && {
      resolveThread: async (
        c: HostConfig,
        r: Repository,
        guard: ThreadGuard,
        delivery: WriteDelivery,
      ): Promise<WriteReceipt> => {
        if (!native.resolveThread) {
          throw new Error('Threads are not supported')
        }
        return native.resolveThread(config(c), local(c, r), guard, delivery)
      },
    }),
    ...(native.threadReplies && {
      threadReplies: async (c: HostConfig, r: Repository, since: string) => {
        if (!native.threadReplies) {
          throw new Error('Threads are not supported')
        }
        const found = await native.threadReplies(config(c), local(c, r), since)
        return {
          replies: found.replies.map((reply) => ({ ...reply, id: prefix(c) + reply.id })),
          complete: found.complete,
        }
      },
    }),
    ...(native.threadMessages && {
      threadMessages: async (
        c: HostConfig,
        r: Repository,
        number: number,
        rootId: string,
        replyId: string,
      ) => {
        if (!native.threadMessages) {
          throw new Error('Threads are not supported')
        }
        // Reply IDs are scoped like command IDs. Only this instance's own IDs go back to it.
        const scoped = prefix(c)
        if (!replyId.startsWith(scoped)) {
          return undefined
        }
        return native.threadMessages(
          config(c),
          local(c, r),
          number,
          rootId,
          replyId.slice(scoped.length),
        )
      },
    }),
    ...(native.configureWebhook && {
      configureWebhook: async (c: HostConfig, hook: { url: string; secret: string }) => {
        if (!native.configureWebhook) {
          throw new Error('Webhooks are not supported')
        }
        return native.configureWebhook(config(c), hook)
      },
    }),
    ...(native.verifyWebhook && {
      verifyWebhook: (host: HostIdentity, request: WebhookRequest, secret: string) => {
        if (!native.verifyWebhook || !sameInstance(definition, host)) {
          return { status: 'unauthorized' } as const
        }
        const verdict = native.verifyWebhook(request, secret)
        if (verdict.status !== 'accepted' || verdict.wake.kind !== 'repository') {
          return verdict
        }
        const id = prefix(host) + verdict.wake.repositoryId
        return {
          ...verdict,
          wake: ownsRepository(host, id)
            ? ({ kind: 'repository', repositoryId: id } as const)
            : ({ kind: 'ignore' } as const),
        }
      },
    }),
    ...(native.completeRegistration &&
      connection && {
        completeRegistration: async (code: string) => {
          if (!native.completeRegistration) {
            throw new Error('Registration is not supported')
          }
          const done = await native.completeRegistration(code)
          return {
            ...connection(done.connection),
            slug: done.slug,
            ...(done.webhookSecret ? { webhookSecret: done.webhookSecret } : null),
          }
        },
      }),
  }
}

/**
 * GitHub's App manifest flow: POST `manifest` to `url`; GitHub returns `code` and `state`.
 * Organization Apps are created under the organization's settings instead of the user's.
 */
const githubRegistration = (options: RegistrationOptions) => ({
  url: `${
    options.owner
      ? `https://github.com/organizations/${encodeURIComponent(options.owner)}/settings/apps/new`
      : 'https://github.com/settings/apps/new'
  }?state=${encodeURIComponent(options.state)}`,
  manifest: JSON.stringify(
    appManifest({
      redirectUrl: options.redirectUrl,
      ...(options.hookUrl ? { hookUrl: options.hookUrl } : null),
      posting: options.posting,
      name: `Rook ${randomBytes(3).toString('hex')}`,
    }),
  ),
})

export function githubHost(native: CodeHost<{ appId: string; privateKey: string }>) {
  const driver = defineHost(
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
    (c) => ({ account: c.appId, credential: c.privateKey }),
  )
  return { ...driver, registrationForm: githubRegistration }
}
