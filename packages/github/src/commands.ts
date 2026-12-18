import type { CommandKind, HostCommand, Repository } from '@rook/core'
import type { Context } from './context'
import { GitHubError, HttpError } from './errors'
import { clean } from './markdown'
import { appInfo } from './repos'
import { checkRepository, int, isLogin, optRec, optStr, rec, recs } from './validate'
import type { AppConfig, CheckedRepo } from './validate'

const MAX_COMMENT_PAGES = 20
const MAINTAINER_ROLES = new Set(['admin', 'maintain', 'write'])
// Cheap pre-filter on GitHub's own association before spending an API call on the real role.
const PLAUSIBLE_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])

/** Drop everything that is quoted, code, hidden or indented, so only live prose remains. */
export function proseLines(body: string): Array<string> {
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

export type { CommandKind }

/** Verbs that must be the entire comment, with nothing hidden or added around them. */
const WHOLE: ReadonlyArray<CommandKind> = ['pause', 'resume', 'resolve', 'help']

/**
 * The command a comment asks for, if any. `review` and `full review` may stand on their own line
 * between other prose. `pause`, `resume`, `resolve` and `help` must be the whole comment. Quoted
 * text, code, HTML comments, extra words and a second command line never count. Configured
 * aliases only work for `review`.
 */
export function parseCommand(
  body: string,
  slug: string,
  aliases: ReadonlyArray<string> = [],
): CommandKind | undefined {
  const own = new Set(['/rook', `@${slug.toLowerCase()}`])
  const whole = /^(\S+)[ \t]+([a-z]+)$/i.exec(body.trim())
  if (whole && own.has(whole[1].toLowerCase())) {
    const kind = WHOLE.find((verb) => verb === whole[2].toLowerCase())
    if (kind) {
      return kind
    }
  }
  const triggers = new Set(own)
  for (const alias of aliases) {
    if (/^[@/][A-Za-z0-9_-]{1,40}$/.test(alias)) {
      triggers.add(alias.toLowerCase())
    }
  }
  const found: Array<CommandKind> = []
  for (const line of proseLines(body)) {
    const match = /^(\S+)[ \t]+(?:(full)[ \t]+)?(review|pause|resume|resolve|help)$/i.exec(
      line.trim(),
    )
    if (!match || !triggers.has(match[1].toLowerCase())) {
      continue
    }
    if (match[3].toLowerCase() !== 'review') {
      // A whole-comment verb with other text around it is not a command at all.
      return undefined
    }
    if (match[2] && !own.has(match[1].toLowerCase())) {
      continue
    }
    found.push(match[2] ? 'full-review' : 'review')
  }
  // One request per comment, so a second command line can't sneak in another action.
  return found.length === 1 ? found[0] : undefined
}

/** True when the comment asks for a regular review. Kept for callers that only need that. */
export function isReviewCommand(
  body: string,
  slug: string,
  aliases: ReadonlyArray<string> = [],
): boolean {
  return parseCommand(body, slug, aliases) === 'review'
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

/**
 * Cached lookups for one poll: whether a login has write, maintain or admin permission, and whether
 * a pull request is open in this repository (not a fork's base elsewhere).
 */
export function accessChecks(ctx: Context, config: AppConfig, checked: CheckedRepo) {
  const { client } = ctx.session(config)
  const scope = { kind: 'installation', installationId: checked.installationId } as const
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

  return { isMaintainer, isOpenPull }
}

type VerifiedCommand = HostCommand

export async function commands(
  ctx: Context,
  config: AppConfig,
  repo: Repository,
  since: string,
): Promise<Array<VerifiedCommand>> {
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

  const { isMaintainer, isOpenPull } = accessChecks(ctx, config, checked)

  const seen = new Set<string>()
  const found: Array<VerifiedCommand & { at: number; order: number }> = []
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
    const kind = parseCommand(body, app.slug, ctx.deps.aliases)
    if (!kind) {
      continue
    }
    const actorId = user.id
    if (typeof actorId !== 'number' || !Number.isSafeInteger(actorId) || actorId <= 0) {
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
    found.push({ id, number, createdAt, kind, actorId: String(actorId), at, order: Number(id) })
  }
  // Same-second comments keep GitHub's numeric order. IDs are safe integers (`int` checks).
  return found
    .sort((a, b) => a.at - b.at || a.order - b.order)
    .map(({ at: _at, order: _order, ...command }) => command)
}
