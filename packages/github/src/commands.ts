import type { Repository } from '@rook/core'
import type { Context } from './context'
import { GitHubError, HttpError } from './errors'
import { clean } from './markdown'
import { appInfo } from './repos'
import { checkRepository, int, isLogin, optRec, optStr, rec, recs } from './validate'
import type { AppConfig } from './validate'

const MAX_COMMENT_PAGES = 20
const MAINTAINER_ROLES = new Set(['admin', 'maintain', 'write'])
// Cheap pre-filter on GitHub's own association before spending an API call on the real role.
const PLAUSIBLE_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])

/** Drop everything that is quoted, code, hidden or indented, so only live prose remains. */
function proseLines(body: string): Array<string> {
  // Strip hidden HTML comments from the raw text first (clean() defuses `<!--`).
  const text = clean(body.replaceAll(/<!--[\s\S]*?(?:-->|$)/g, ''))
  const out: Array<string> = []
  let fence: { char: string; length: number } | undefined
  for (const line of text.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) {
      if (
        marker &&
        marker[1][0] === fence.char &&
        marker[1].length >= fence.length &&
        /^ {0,3}[`~]+\s*$/.test(line)
      ) {
        fence = undefined
      }
      continue
    }
    if (marker) {
      fence = { char: marker[1][0], length: marker[1].length }
      continue
    }
    if (/^ {0,3}>/.test(line)) {
      continue
    } // quoted
    if (/^(?: {4,}|\t)/.test(line)) {
      continue
    } // indented code
    out.push(line)
  }
  return out
}

/**
 * True when a line of the comment is exactly `/rook review`, `@<slug> review` or a configured
 * alias plus `review`. Quoted text, code, HTML comments and surrounding prose never count.
 */
export function isReviewCommand(
  body: string,
  slug: string,
  aliases: ReadonlyArray<string> = [],
): boolean {
  const triggers = new Set(['/rook', `@${slug.toLowerCase()}`])
  for (const alias of aliases) {
    if (/^[@/][A-Za-z0-9_-]{1,40}$/.test(alias)) {
      triggers.add(alias.toLowerCase())
    }
  }
  return proseLines(body).some((line) => {
    const match = /^(\S+)[ \t]+review$/i.exec(line.trim())
    return match !== null && triggers.has(match[1].toLowerCase())
  })
}

function issueNumber(url: unknown, owner: string, name: string): number | undefined {
  if (typeof url !== 'string') {
    return undefined
  }
  const match = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/issues\/(\d{1,12})$/.exec(
    url,
  )
  if (!match) {
    return undefined
  }
  if (
    match[1].toLowerCase() !== owner.toLowerCase() ||
    match[2].toLowerCase() !== name.toLowerCase()
  ) {
    return undefined
  }
  return Number(match[3])
}

export async function commands(
  ctx: Context,
  config: AppConfig,
  repo: Repository,
  since: string,
): Promise<Array<{ id: string; number: number; createdAt: string }>> {
  const checked = checkRepository(repo)
  const sinceMs = typeof since === 'string' ? Date.parse(since) : Number.NaN
  if (Number.isNaN(sinceMs)) {
    throw new GitHubError('invalid_input', 'since must be an ISO timestamp')
  }
  const { client } = ctx.session(config)
  const scope = { kind: 'installation', installationId: checked.installationId } as const
  const app = await appInfo(ctx, config)

  // One repository-wide request, not one per pull request.
  const comments = recs(
    await client.paginate(
      scope,
      'GET /repos/{owner}/{repo}/issues/comments',
      {
        owner: checked.owner,
        repo: checked.name,
        since: new Date(sinceMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      },
      { maxPages: MAX_COMMENT_PAGES, cache: true },
    ),
    'comments',
  )

  const maintainers = new Map<string, boolean>()
  const openPulls = new Map<number, boolean>()

  async function isMaintainer(login: string): Promise<boolean> {
    const known = maintainers.get(login.toLowerCase())
    if (known !== undefined) {
      return known
    }
    let allowed = false
    try {
      const res = await client.get(
        scope,
        'GET /repos/{owner}/{repo}/collaborators/{username}/permission',
        {
          owner: checked.owner,
          repo: checked.name,
          username: login,
        },
      )
      const data = rec(res.data, 'permission')
      allowed = MAINTAINER_ROLES.has(String(data.role_name ?? data.permission))
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) {
        throw error
      }
    }
    maintainers.set(login.toLowerCase(), allowed)
    return allowed
  }

  async function isOpenPull(number: number): Promise<boolean> {
    const known = openPulls.get(number)
    if (known !== undefined) {
      return known
    }
    let open = false
    try {
      const res = await client.get(
        scope,
        'GET /repos/{owner}/{repo}/pulls/{pull_number}',
        {
          owner: checked.owner,
          repo: checked.name,
          pull_number: number,
        },
        { cache: true },
      )
      const data = rec(res.data, 'pull request')
      const baseRepo = optRec(optRec(data.base)?.repo)
      open = data.state === 'open' && baseRepo !== undefined && baseRepo.id === checked.repositoryId
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) {
        throw error
      }
    }
    openPulls.set(number, open)
    return open
  }

  const seen = new Set<string>()
  const found: Array<{ id: string; number: number; createdAt: string; at: number; order: number }> =
    []
  for (const comment of comments) {
    const user = optRec(comment.user)
    const login = optStr(user?.login)
    const createdAt = optStr(comment.created_at)
    const body = optStr(comment.body)
    if (!user || !login || !createdAt || body === undefined) {
      continue
    }
    if (user.type !== 'User' || !isLogin(login)) {
      continue
    } // ignore bots (including Rook's own output)
    const at = Date.parse(createdAt)
    if (Number.isNaN(at) || at < sinceMs) {
      continue
    } // edited old comments do not trigger
    if (!isReviewCommand(body, app.slug, ctx.deps.aliases)) {
      continue
    }
    if (!PLAUSIBLE_ASSOCIATIONS.has(String(comment.author_association))) {
      continue
    }
    const number = issueNumber(comment.issue_url, checked.owner, checked.name)
    if (number === undefined) {
      continue
    }
    const id = String(int(comment.id, 'comment id'))
    if (seen.has(id)) {
      continue
    }
    if (!(await isMaintainer(login))) {
      continue
    }
    if (!(await isOpenPull(number))) {
      continue
    }
    seen.add(id)
    found.push({ id, number, createdAt, at, order: Number(id) })
  }
  return found
    .sort((a, b) => a.at - b.at || a.order - b.order)
    .map(({ id, number, createdAt }) => ({ id, number, createdAt }))
}
