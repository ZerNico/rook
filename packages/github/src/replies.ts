import type { HostWrite, Repository, WriteDelivery, WriteReceipt } from '@rook/core'
import type { Context } from './context'
import { GitHubError, HttpError, NotSentError, RateLimitError } from './errors'
import { publicationLock } from './publish'
import { appInfo } from './repos'
import { checkRepository, int, optRec, optStr, rec, recs } from './validate'
import type { AppConfig, CheckedRepo, Rec } from './validate'

const MAX_COMMENT_PAGES = 50
const MAX_BODY = 4000

/** The hidden marker that ends each of Rook's command replies. The key is the durable action ID. */
export const ACK_MARKER_RE = /<!-- rook:ack:v1 key=([0-9a-f]{32}) -->\s*$/

export function ackMarker(key: string): string {
  return `<!-- rook:ack:v1 key=${key} -->`
}

/** Only comments by this App's own bot user count as Rook's. */
export function botMatcher(slug: string): (user: unknown) => boolean {
  const login = `${slug}[bot]`.toLowerCase()
  return (user) => {
    const u = optRec(user)
    return u?.type === 'Bot' && typeof u.login === 'string' && u.login.toLowerCase() === login
  }
}

export function checkWrite(write: HostWrite): void {
  if (!Number.isSafeInteger(write.number) || write.number < 1) {
    throw new GitHubError('invalid_input', 'Invalid pull request number')
  }
  if (!/^[0-9a-f]{32}$/.test(write.key)) {
    throw new GitHubError('invalid_input', 'Invalid write key')
  }
  if (typeof write.body !== 'string' || write.body.trim() === '' || write.body.length > MAX_BODY) {
    throw new GitHubError('invalid_input', 'Invalid reply text')
  }
}

/** The pull request is still open in this repository and not archived. */
export async function openHere(
  ctx: Context,
  config: AppConfig,
  checked: CheckedRepo,
  number: number,
): Promise<Rec | undefined> {
  const { client } = ctx.session(config)
  const scope = { kind: 'installation', installationId: checked.installationId } as const
  try {
    const response = await client.get(scope, 'GET /repos/{owner}/{repo}/pulls/{pull_number}', {
      owner: checked.owner,
      repo: checked.name,
      pull_number: number,
    })
    const live = rec(response.data, 'pull request')
    const baseRepo = optRec(optRec(live.base)?.repo)
    if (
      live.state !== 'open' ||
      live.number !== number ||
      baseRepo?.id !== checked.repositoryId ||
      baseRepo.archived === true
    ) {
      return undefined
    }
    return live
  } catch (error) {
    if (error instanceof HttpError && (error.status === 404 || error.status === 410)) {
      return undefined
    }
    throw error
  }
}

/**
 * How a failed write ended. A definite refusal wrote nothing. A rate limit refusal wrote
 * nothing either and can wait. Anything uncertain has to be looked up.
 */
export function refusal(error: unknown): WriteReceipt | undefined {
  if (error instanceof RateLimitError) {
    return { status: 'retry', retryAfterMs: error.retryAfterMs }
  }
  if (error instanceof NotSentError) {
    return { status: 'retry' }
  }
  if (error instanceof HttpError && !error.uncertain) {
    return { status: 'denied' }
  }
  return undefined
}

/** Post Rook's reply to a command as a PR conversation comment, at most once per key. */
export async function comment(
  ctx: Context,
  config: AppConfig,
  repo: Repository,
  write: HostWrite,
  delivery: WriteDelivery,
): Promise<WriteReceipt> {
  checkWrite(write)
  const checked = checkRepository(repo)
  const { client } = ctx.session(config)
  const scope = { kind: 'installation', installationId: checked.installationId } as const
  const target = { owner: checked.owner, repo: checked.name }
  return ctx.exclusive(publicationLock(checked, write.number), async () => {
    const app = await appInfo(ctx, config)
    const isBot = botMatcher(app.slug)
    const marker = ackMarker(write.key)
    const find = async () => {
      const comments = recs(
        await client.paginate(
          scope,
          'GET /repos/{owner}/{repo}/issues/{issue_number}/comments',
          { ...target, issue_number: write.number },
          { maxPages: MAX_COMMENT_PAGES },
        ),
        'comments',
      )
      const mine = comments.filter(
        (c) => isBot(c.user) && ACK_MARKER_RE.exec(optStr(c.body) ?? '')?.[1] === write.key,
      )
      return mine.length > 0 ? String(int(mine[0].id, 'comment id')) : undefined
    }
    if (delivery.reconcileOnly) {
      const id = await find()
      return id ? { status: 'sent', remoteId: id } : { status: 'missing' }
    }
    if (!(await openHere(ctx, config, checked, write.number)) || !(await delivery.beforeWrite())) {
      return { status: 'stale' }
    }
    try {
      const response = await client.write(
        scope,
        'POST /repos/{owner}/{repo}/issues/{issue_number}/comments',
        { ...target, issue_number: write.number, body: `${write.body.trim()}\n\n${marker}` },
      )
      const data = rec(response.data, 'comment')
      return { status: 'sent', remoteId: String(int(data.id, 'comment id')) }
    } catch (error) {
      const refused = refusal(error)
      if (refused) {
        return refused
      }
      const id = await find().catch(() => undefined)
      return id ? { status: 'sent', remoteId: id } : { status: 'missing' }
    }
  })
}
