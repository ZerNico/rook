import type { OpenPullRequest, PullRequest, PullStatus, Repository } from '@rook/core'
import { field } from './client'
import type { AppRecord, Context } from './context'
import { GitHubError } from './errors'
import { checkRepository, int, isRec, isSlug, optRec, optStr, rec, recs, str } from './validate'
import type { AppConfig, Rec } from './validate'

const MAX_INSTALLATION_PAGES = 10
const MAX_REPOSITORY_PAGES = 50
const MAX_PULL_PAGES = 20

/** Write permissions Rook accepts. Everything else (administration, workflows, …) is refused. */
const ALLOWED_WRITE_PERMISSIONS = new Set(['pull_requests', 'issues'])
/**
 * Optional, never admin. `checks` lets live progress use one check run. GitHub requires `contents`
 * to resolve a review thread. Only that request gets a token with it.
 */
const OPTIONAL_WRITE_PERMISSIONS = new Set(['checks', 'contents'])

const APP_MEMO_MS = 600_000

/** `GET /app` (JWT), memoized for ten minutes unless `fresh`. Validated slug and numeric id. */
export async function appInfo(ctx: Context, config: AppConfig, fresh = false): Promise<AppRecord> {
  const session = ctx.session(config)
  const now = ctx.deps.now()
  if (!fresh && session.app && now - session.app.at < APP_MEMO_MS) {
    return session.app.value
  }
  const res = await session.client.get({ kind: 'app' }, 'GET /app', {}, { cache: true })
  const data = rec(res.data, 'app')
  const slug = data.slug
  if (!isSlug(slug)) {
    throw new GitHubError('invalid_response', 'GitHub returned an invalid app slug')
  }
  const value = { id: int(data.id, 'app id'), slug, permissions: optRec(data.permissions) ?? {} }
  session.app = { at: now, value }
  return value
}

const PERMISSION_RECHECK_MS = 60_000

/**
 * App info that has `permission` at `write` if GitHub says so now. A memo without it is
 * refreshed once it is a minute old, so a newly approved permission works on the next run
 * without asking GitHub on every call.
 */
export async function appWithWrite(
  ctx: Context,
  config: AppConfig,
  permission: string,
): Promise<AppRecord> {
  const app = await appInfo(ctx, config)
  if (app.permissions[permission] === 'write') {
    return app
  }
  const memo = ctx.session(config).app
  return memo && ctx.deps.now() - memo.at < PERMISSION_RECHECK_MS ? app : appInfo(ctx, config, true)
}

export async function connect(
  ctx: Context,
  config: AppConfig,
  fresh = true,
): Promise<{ slug: string; checks: boolean }> {
  const info = await appInfo(ctx, config, fresh)
  const excessive = Object.entries(info.permissions)
    .filter(
      ([name, level]) =>
        (level === 'write' &&
          !ALLOWED_WRITE_PERMISSIONS.has(name) &&
          !OPTIONAL_WRITE_PERMISSIONS.has(name)) ||
        // An App that can't post has no threads to resolve.
        (name === 'contents' && level === 'write' && info.permissions.pull_requests !== 'write') ||
        (level === 'admin' && !ALLOWED_WRITE_PERMISSIONS.has(name)),
    )
    .map(([name]) => name)
    .sort()
  if (excessive.length > 0) {
    throw new GitHubError(
      'invalid_input',
      `The GitHub App has more access than Rook needs (write: ${excessive.join(', ')}). Remove it, or create a dedicated app.`,
    )
  }
  return { slug: info.slug, checks: info.permissions.checks === 'write' }
}

export async function repositories(ctx: Context, config: AppConfig): Promise<Array<Repository>> {
  const { client } = ctx.session(config)
  const installations = recs(
    await client.paginate(
      { kind: 'app' },
      'GET /app/installations',
      {},
      { maxPages: MAX_INSTALLATION_PAGES, cache: true },
    ),
    'installations',
  )
  const found = new Map<string, Repository>()
  for (const installation of installations) {
    if (installation.suspended_at) {
      continue
    }
    const installationId = int(installation.id, 'installation id')
    const items = recs(
      await client.paginate(
        { kind: 'installation', installationId },
        'GET /installation/repositories',
        {},
        { extract: field('repositories'), maxPages: MAX_REPOSITORY_PAGES, cache: true },
      ),
      'repositories',
    )
    for (const item of items) {
      if (item.archived === true || item.disabled === true) {
        continue
      }
      const fullName = optStr(item.full_name)
      if (fullName === undefined) {
        continue
      }
      try {
        // Reject names that would not survive our own validation later.
        checkRepository({
          id: String(item.id),
          fullName,
          installationId,
          enabled: false,
          publish: false,
        })
      } catch {
        continue
      }
      const id = String(int(item.id, 'repository id'))
      // Automation is always opt-in: everything starts disabled. First installation wins.
      if (!found.has(id)) {
        found.set(id, { id, fullName, installationId, enabled: false, publish: false })
      }
    }
  }
  return [...found.values()].sort((a, b) => a.fullName.localeCompare(b.fullName))
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/

/** A GitHub timestamp, normalized to `toISOString()`. Anything else is dropped, never guessed. */
function isoInstant(value: unknown): string | undefined {
  if (typeof value !== 'string' || !ISO_INSTANT.test(value)) {
    return undefined
  }
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

/** The repository's default branch as reported by GitHub. Absent when missing or implausible. */
function branchName(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) {
    return undefined
  }
  // Control characters are single UTF-16 units, so scanning units is exact.
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {
      return undefined
    }
  }
  return value
}

export function pullFromPayload(item: Rec, repositoryId: number, fullName: string): PullRequest {
  const base = rec(item.base, 'pull base')
  const head = rec(item.head, 'pull head')
  const baseRepo = rec(base.repo, 'pull base repo')
  if (int(baseRepo.id, 'base repo id') !== repositoryId) {
    throw new GitHubError(
      'invalid_response',
      'Pull request belongs to a different repository than expected',
    )
  }
  const number = int(item.number, 'pull number')
  const headRepo = optRec(head.repo)
  const user = optRec(item.user)
  const id = user?.id
  const createdAt = isoInstant(item.created_at)
  const defaultBranch = branchName(baseRepo.default_branch)
  const labels =
    Array.isArray(item.labels) && item.labels.length <= 100
      ? item.labels.map((label: unknown) => optStr(optRec(label)?.name))
      : undefined
  return {
    ...(createdAt ? { createdAt } : null),
    ...(defaultBranch ? { defaultBranch } : null),
    ...(labels?.every((label): label is string => !!label && label.length <= 100)
      ? { labels }
      : null),
    ...(typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? { authorId: id } : null),
    number,
    title: str(item.title, 'pull title').slice(0, 300),
    author: optStr(user?.login) ?? 'ghost',
    draft: item.draft === true,
    base: str(base.ref, 'base ref'),
    head: str(head.ref, 'head ref'),
    headSha: str(head.sha, 'head sha'),
    baseSha: str(base.sha, 'base sha'),
    // A deleted fork (no head repo) is treated as a fork.
    fork: !headRepo || int(headRepo.id, 'head repo id') !== repositoryId,
    url: `https://github.com/${fullName}/pull/${number}`,
  }
}

export async function pulls(
  ctx: Context,
  config: AppConfig,
  repo: Repository,
): Promise<Array<OpenPullRequest>> {
  const checked = checkRepository(repo)
  const { client } = ctx.session(config)
  const items = await client.paginate(
    { kind: 'installation', installationId: checked.installationId },
    'GET /repos/{owner}/{repo}/pulls',
    { owner: checked.owner, repo: checked.name, state: 'open', sort: 'updated', direction: 'desc' },
    { maxPages: MAX_PULL_PAGES, cache: true },
  )
  const out: Array<OpenPullRequest> = []
  for (const item of items) {
    if (!isRec(item)) {
      throw new GitHubError('invalid_response', 'Unexpected GitHub response: pull request')
    }
    const pr = pullFromPayload(item, checked.repositoryId, repo.fullName)
    // Never hand out SHAs we would later refuse to fetch.
    if (/^[0-9a-f]{40}$/.test(pr.headSha) && /^[0-9a-f]{40}$/.test(pr.baseSha)) {
      // GitHub caps descriptions at 65,536 characters. Only the automatic review gate reads it.
      const description = typeof item.body === 'string' ? item.body.slice(0, 65_536) : undefined
      out.push(description ? { ...pr, description } : pr)
    }
  }
  return out
}

/** The current description of one pull request, for the reviewer only. Never stored. */
export async function pullDescription(
  ctx: Context,
  config: AppConfig,
  repo: Repository,
  number: number,
): Promise<string | undefined> {
  const checked = checkRepository(repo)
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new GitHubError('invalid_input', 'Invalid pull request number')
  }
  const response = await ctx
    .session(config)
    .client.get(
      { kind: 'installation', installationId: checked.installationId },
      'GET /repos/{owner}/{repo}/pulls/{pull_number}',
      { owner: checked.owner, repo: checked.name, pull_number: number },
      { cache: true },
    )
  const item = rec(response.data, 'pull request')
  // The same identity checks as the status: the payload must be this repository's pull request.
  if (pullFromPayload(item, checked.repositoryId, repo.fullName).number !== number) {
    throw new GitHubError('invalid_response', 'Unexpected pull request')
  }
  // GitHub caps descriptions at 65,536 characters. The reviewer bounds it much further.
  return typeof item.body === 'string' && item.body ? item.body.slice(0, 65_536) : undefined
}

/** The open list cannot tell a merge from a close. Read the PR itself, even
 * for historical reviews and repositories with automatic reviews off. */
export async function pullStatus(
  ctx: Context,
  config: AppConfig,
  repo: Repository,
  number: number,
): Promise<PullStatus> {
  const checked = checkRepository(repo)
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new GitHubError('invalid_input', 'Invalid pull request number')
  }
  const response = await ctx
    .session(config)
    .client.get(
      { kind: 'installation', installationId: checked.installationId },
      'GET /repos/{owner}/{repo}/pulls/{pull_number}',
      { owner: checked.owner, repo: checked.name, pull_number: number },
      { cache: true },
    )
  const item = rec(response.data, 'pull request')
  const pr = pullFromPayload(item, checked.repositoryId, repo.fullName)
  if (
    pr.number !== number ||
    (item.state !== 'open' && item.state !== 'closed') ||
    ![pr.headSha, pr.baseSha].every((s) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(s))
  ) {
    throw new GitHubError('invalid_response', 'Unexpected pull request status')
  }
  const merged =
    item.merged === true ||
    (typeof item.merged_at === 'string' && Number.isFinite(Date.parse(item.merged_at)))
  const state = merged ? 'merged' : item.state === 'closed' ? 'closed' : pr.draft ? 'draft' : 'open'
  return {
    state,
    headSha: pr.headSha,
    baseSha: pr.baseSha,
    ...(pr.authorId ? { authorId: pr.authorId } : null),
    ...(state === 'open' && typeof item.mergeable === 'boolean'
      ? { mergeable: item.mergeable }
      : null),
  }
}
