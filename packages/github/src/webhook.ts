import { createHmac, timingSafeEqual } from 'node:crypto'
import { appEvents, appPermissions } from '@rook/core'
import type {
  AppAccess,
  AppEvent,
  AppPermission,
  WebhookRequest,
  WebhookVerdict,
  WebhookWake,
} from '@rook/core'
import type { Context } from './context'
import { GitHubError } from './errors'
import { assertAppConfig, int, isRec, isSlug, rec } from './validate'
import type { AppConfig } from './validate'

const SIGNATURE = /^sha256=([0-9a-f]{64})$/
const DELIVERY = /^[A-Za-z0-9-]{1,100}$/
const EVENT = /^[a-z_]{1,64}$/

/** Pull request actions that can change what Rook should review or stop reviewing. */
const PULL_ACTIONS = new Set([
  'opened',
  'synchronize',
  'reopened',
  'ready_for_review',
  'closed',
  'labeled',
  'unlabeled',
])

const repositoryOf = (payload: unknown): WebhookWake => {
  const repository = isRec(payload) ? payload.repository : undefined
  const id = isRec(repository) ? repository.id : undefined
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0
    ? { kind: 'repository', repositoryId: String(id) }
    : { kind: 'ignore' }
}

/**
 * Which poll a delivery should trigger. The payload only selects a repository to look at sooner;
 * pull request state, commands and permissions are read again through the API.
 */
const wakeFor = (event: string, payload: unknown): WebhookWake => {
  const action = isRec(payload) ? payload.action : undefined
  switch (event) {
    case 'ping':
      return { kind: 'ping' }
    case 'installation':
    case 'installation_repositories':
      return { kind: 'sync' }
    case 'pull_request': {
      const changes = isRec(payload) ? payload.changes : undefined
      if (
        (typeof action === 'string' && PULL_ACTIONS.has(action)) ||
        (action === 'edited' && isRec(changes) && changes.base !== undefined)
      ) {
        return repositoryOf(payload)
      }
      return { kind: 'ignore' }
    }
    case 'issue_comment': {
      const issue = isRec(payload) ? payload.issue : undefined
      return action === 'created' && isRec(issue) && issue.pull_request !== undefined
        ? repositoryOf(payload)
        : { kind: 'ignore' }
    }
    // A reply in a review thread. The poll decides from the API whether Rook should answer.
    case 'pull_request_review_comment':
      return action === 'created' ? repositoryOf(payload) : { kind: 'ignore' }
    default:
      return { kind: 'ignore' }
  }
}

/**
 * Check `X-Hub-Signature-256` over the exact body bytes with a constant-time comparison. Nothing
 * from the body is parsed before the signature matches.
 */
export function verifyWebhook(request: WebhookRequest, secret: string): WebhookVerdict {
  const match = SIGNATURE.exec(request.headers['x-hub-signature-256'] ?? '')
  if (!match || !secret) {
    return { status: 'unauthorized' }
  }
  const expected = createHmac('sha256', secret).update(request.body).digest()
  const actual = Buffer.from(match[1], 'hex')
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { status: 'unauthorized' }
  }
  const event = request.headers['x-github-event'] ?? ''
  const deliveryId = request.headers['x-github-delivery'] ?? ''
  if (!EVENT.test(event) || !DELIVERY.test(deliveryId)) {
    return { status: 'malformed' }
  }
  let payload: unknown
  try {
    payload = JSON.parse(Buffer.from(request.body).toString('utf8'))
  } catch {
    return { status: 'malformed' }
  }
  return { status: 'accepted', deliveryId, event, wake: wakeFor(event, payload) }
}

/** Point the App's webhook at Rook. GitHub's API cannot activate it or choose events. */
export async function configureWebhook(
  ctx: Context,
  config: AppConfig,
  hook: { url: string; secret: string },
): Promise<void> {
  const url = new URL(hook.url)
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new GitHubError('invalid_input', 'The webhook address must use HTTPS')
  }
  if (!/^[0-9a-f]{32,128}$/.test(hook.secret)) {
    throw new GitHubError('invalid_input', 'The webhook secret is malformed')
  }
  const { client } = ctx.session(config)
  // Octokit reserves `url` as the request address, so send the body as `data`.
  // Otherwise the webhook address replaces the API URL and auth falls back to
  // an installation token, which this App-level route can't use.
  await client.write({ kind: 'app' }, 'PATCH /app/hook/config', {
    data: { url: url.href, content_type: 'json', secret: hook.secret, insecure_ssl: '0' },
  })
}

const MANIFEST_CODE = /^[A-Za-z0-9_-]{1,100}$/

/**
 * Exchange a one-time App manifest code for the new App's credentials. GitHub answers without
 * authentication; the code is valid for one hour and only once.
 */
export async function completeRegistration(
  ctx: Context,
  code: string,
): Promise<{ connection: AppConfig; slug: string; webhookSecret?: string }> {
  if (!MANIFEST_CODE.test(code)) {
    throw new GitHubError('invalid_input', 'The GitHub registration code is malformed')
  }
  const response = await ctx.deps
    .anonymousTransport()
    .request(
      { kind: 'app' },
      'POST /app-manifests/{code}/conversions',
      { code },
      { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    )
  const data = rec(response.data, 'app manifest conversion')
  const connection = {
    appId: String(int(data.id, 'app id')),
    privateKey: typeof data.pem === 'string' ? data.pem.trim() : '',
  }
  assertAppConfig(connection)
  if (!isSlug(data.slug)) {
    throw new GitHubError('invalid_response', 'GitHub returned an invalid app slug')
  }
  const secret = data.webhook_secret
  return {
    connection,
    slug: data.slug,
    ...(typeof secret === 'string' && secret.length >= 16 && secret.length <= 256
      ? { webhookSecret: secret }
      : null),
  }
}

export interface ManifestOptions {
  /** Where GitHub returns the browser with `code` and `state`. */
  redirectUrl: string
  /** Webhook address, only when GitHub can reach it. */
  hookUrl?: string
  posting: boolean
  name: string
}

/** The App manifest Rook proposes. Permissions match what Rook accepts in `connect`. */
export interface AppManifest {
  name: string
  url: string
  redirect_url: string
  public: false
  default_permissions: Readonly<Partial<Record<AppPermission, AppAccess>>>
  hook_attributes?: { url: string; active: true }
  default_events?: ReadonlyArray<AppEvent>
}

/** Permissions and events come from `@rook/core`, which the browser also shows before creating. */
export function appManifest(options: ManifestOptions): AppManifest {
  const shape = { posting: options.posting, webhook: Boolean(options.hookUrl) }
  return {
    name: options.name,
    // A neutral homepage. The operator's private hostname never goes on a public page.
    url: 'https://github.com',
    redirect_url: options.redirectUrl,
    public: false,
    default_permissions: appPermissions(shape),
    ...(options.hookUrl
      ? {
          hook_attributes: { url: options.hookUrl, active: true },
          default_events: appEvents(shape),
        }
      : null),
  }
}
