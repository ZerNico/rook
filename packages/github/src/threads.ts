import type {
  FindingThread,
  Repository,
  StaleReason,
  ThreadGuard,
  WriteDelivery,
  WriteReceipt,
} from '@rook/core'
import type { Context } from './context'
import { GitHubError } from './errors'
import { publicationLock } from './publish'
import { ANSWER_MARKER_RE } from './conversations'
import { FINDING_MARKER_RE } from './render'
import { botMatcher, openHere, refusal } from './replies'
import { appInfo } from './repos'
import { checkRepository, int, isRec, optRec, optStr, rec, recs } from './validate'
import type { AppConfig, CheckedRepo, Rec } from './validate'

/** The hidden marker that ends Rook's reply in a thread whose fix it verified. */
export const ADDRESS_MARKER_RE = /<!-- rook:address:v1 key=([0-9a-f]{32}) -->\s*$/
const MAX_THREAD_PAGES = 10
const MAX_COMMENT_PAGES = 50

// Fixed documents. Only typed variables change, never the query text.
const THREADS_QUERY = `query RookThreads($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    databaseId
    pullRequest(number: $number) {
      number
      reviewThreads(first: 50, after: $after) {
        pageInfo { endCursor hasNextPage }
        nodes {
          id
          isResolved
          viewerCanReply
          viewerCanResolve
          root: comments(first: 1) { nodes { fullDatabaseId createdAt body author { __typename login } } }
          recent: comments(last: 50) { nodes { createdAt body author { __typename login } } }
        }
      }
    }
  }
}`

const RESOLVE_MUTATION = `mutation RookResolve($id: ID!) {
  resolveReviewThread(input: { threadId: $id }) { thread { id isResolved } }
}`

interface LiveThread extends FindingThread {
  canReply: boolean
  canResolve: boolean
  recent: Array<{ rook: boolean; createdAt: string; addressKey?: string }>
}

function graphqlData(response: unknown): Rec {
  const payload = rec(response, 'GraphQL response')
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    throw new GitHubError('invalid_response', 'GitHub GraphQL returned errors')
  }
  return rec(payload.data, 'GraphQL data')
}

/** Rook's finding threads on one PR. Fails closed on anything that doesn't add up. */
async function listThreads(
  ctx: Context,
  config: AppConfig,
  checked: CheckedRepo,
  number: number,
): Promise<{ threads: Array<LiveThread>; complete: boolean }> {
  const { client } = ctx.session(config)
  const scope = { kind: 'installation', installationId: checked.installationId } as const
  const app = await appInfo(ctx, config)
  const slug = app.slug.toLowerCase()
  const isRook = (author: unknown) => {
    const a = optRec(author)
    const login = optStr(a?.login)?.toLowerCase()
    return a?.__typename === 'Bot' && (login === slug || login === `${slug}[bot]`)
  }
  const threads: Array<LiveThread> = []
  const cursors = new Set<string>()
  let after: string | null = null
  for (let page = 0; page < MAX_THREAD_PAGES; page++) {
    const response = await client.get(scope, 'POST /graphql', {
      query: THREADS_QUERY,
      variables: { owner: checked.owner, name: checked.name, number, after },
    })
    const repository = rec(graphqlData(response.data).repository, 'repository')
    if (repository.databaseId !== checked.repositoryId) {
      throw new GitHubError('invalid_response', 'GitHub answered for another repository')
    }
    const pull = rec(repository.pullRequest, 'pull request')
    if (pull.number !== number) {
      throw new GitHubError('invalid_response', 'GitHub answered for another pull request')
    }
    const connection = rec(pull.reviewThreads, 'review threads')
    for (const node of recs(connection.nodes, 'threads')) {
      const root = recs(optRec(node.root)?.nodes, 'root comments')[0]
      const body = optStr(root?.body) ?? ''
      const fingerprint = FINDING_MARKER_RE.exec(body)?.[1]
      const rootId = optStr(root?.fullDatabaseId)
      const createdAt = optStr(root?.createdAt)
      if (!root || !fingerprint || !rootId || !/^\d{1,20}$/.test(rootId) || !createdAt) {
        continue
      }
      if (!isRook(root.author)) {
        continue // a person's copy of a marker is never Rook's thread
      }
      threads.push({
        id: String(node.id),
        rootId,
        fingerprint,
        createdAt,
        resolved: node.isResolved === true,
        canReply: node.viewerCanReply === true,
        canResolve: node.viewerCanResolve === true,
        recent: recs(optRec(node.recent)?.nodes, 'comments').map((c) => {
          const rook = isRook(c.author)
          const key = rook ? ADDRESS_MARKER_RE.exec(optStr(c.body) ?? '')?.[1] : undefined
          return {
            rook,
            createdAt: optStr(c.createdAt) ?? '',
            ...(key ? { addressKey: key } : null),
          }
        }),
      })
    }
    const info = rec(connection.pageInfo, 'page info')
    const next = optStr(info.endCursor)
    if (info.hasNextPage !== true) {
      return { threads, complete: true }
    }
    if (!next || cursors.has(next)) {
      throw new GitHubError('invalid_response', 'GitHub repeated a page of review threads')
    }
    cursors.add(next)
    after = next
  }
  return { threads, complete: false }
}

export async function findingThreads(
  ctx: Context,
  config: AppConfig,
  repo: Repository,
  number: number,
): Promise<{ threads: Array<FindingThread>; complete: boolean }> {
  const checked = checkRepository(repo)
  const { threads, complete } = await listThreads(ctx, config, checked, number)
  return {
    threads: threads.map(({ id, rootId, fingerprint, createdAt, resolved }) => ({
      id,
      rootId,
      fingerprint,
      createdAt,
      resolved,
    })),
    complete,
  }
}

function checkGuard(guard: ThreadGuard): void {
  if (
    !Number.isSafeInteger(guard.number) ||
    guard.number < 1 ||
    !/^[0-9a-f]{32}$/.test(guard.key) ||
    !/^\d{1,20}$/.test(guard.rootId) ||
    !/^[A-Za-z0-9_=-]{1,200}$/.test(guard.threadId) ||
    (guard.marker !== undefined && guard.marker !== 'address' && guard.marker !== 'answer') ||
    (guard.headSha !== undefined && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(guard.headSha))
  ) {
    throw new GitHubError('invalid_input', 'Invalid thread target')
  }
}

/** Why the thread no longer qualifies, if it doesn't. Never undoes a person's decision. */
function problem(thread: LiveThread | undefined, guard: ThreadGuard): StaleReason | undefined {
  if (!thread || thread.rootId !== guard.rootId) {
    return 'missing'
  }
  if (thread.resolved) {
    return 'resolved'
  }
  if (
    guard.respectReopen &&
    thread.recent.some((c) => c.addressKey && c.addressKey !== guard.key)
  ) {
    return 'reopened'
  }
  const since = guard.quietSince ? Date.parse(guard.quietSince) : Number.NaN
  if (
    !Number.isNaN(since) &&
    thread.recent.some((c) => !c.rook && Date.parse(c.createdAt) > since)
  ) {
    return 'disputed'
  }
  return undefined
}

/** Recheck the live PR and the thread inside the lock. A reason means: write nothing. */
async function precheck(
  ctx: Context,
  config: AppConfig,
  checked: CheckedRepo,
  guard: ThreadGuard,
): Promise<{ reason: StaleReason } | { thread: LiveThread }> {
  const live = await openHere(ctx, config, checked, guard.number)
  if (!live) {
    return { reason: 'closed' }
  }
  if (guard.headSha && optRec(live.head)?.sha !== guard.headSha) {
    return { reason: 'moved' }
  }
  const { threads } = await listThreads(ctx, config, checked, guard.number)
  const thread = threads.find((t) => t.id === guard.threadId)
  const reason = problem(thread, guard)
  return reason || !thread ? { reason: reason ?? 'missing' } : { thread }
}

/** Reply in one of Rook's finding threads, at most once per key. */
export async function replyInThread(
  ctx: Context,
  config: AppConfig,
  repo: Repository,
  guard: ThreadGuard,
  body: string,
  delivery: WriteDelivery,
): Promise<WriteReceipt> {
  checkGuard(guard)
  if (typeof body !== 'string' || body.trim() === '' || body.length > 2000) {
    throw new GitHubError('invalid_input', 'Invalid reply text')
  }
  const checked = checkRepository(repo)
  const { client } = ctx.session(config)
  const scope = { kind: 'installation', installationId: checked.installationId } as const
  const target = { owner: checked.owner, repo: checked.name, pull_number: guard.number }
  const answer = guard.marker === 'answer'
  const markerRe = answer ? ANSWER_MARKER_RE : ADDRESS_MARKER_RE
  const marker = `<!-- rook:${answer ? 'answer' : 'address'}:v1 key=${guard.key} -->`
  return ctx.exclusive(publicationLock(checked, guard.number), async () => {
    const isBot = botMatcher((await appInfo(ctx, config)).slug)
    const find = async () => {
      const comments = recs(
        await client.paginate(
          scope,
          'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments',
          target,
          {
            maxPages: MAX_COMMENT_PAGES,
          },
        ),
        'review comments',
      )
      const mine = comments.find(
        (c) =>
          isBot(c.user) &&
          String(c.in_reply_to_id) === guard.rootId &&
          markerRe.exec(optStr(c.body) ?? '')?.[1] === guard.key,
      )
      return mine ? String(int(mine.id, 'comment id')) : undefined
    }
    if (delivery.reconcileOnly) {
      const id = await find()
      return id ? { status: 'sent', remoteId: id } : { status: 'missing' }
    }
    const checkedThread = await precheck(ctx, config, checked, guard)
    if ('reason' in checkedThread) {
      return { status: 'stale', reason: checkedThread.reason }
    }
    if (!checkedThread.thread.canReply) {
      return { status: 'stale', reason: 'not-allowed' }
    }
    if (!(await delivery.beforeWrite())) {
      return { status: 'stale' }
    }
    try {
      const response = await client.write(
        scope,
        'POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies',
        {
          ...target,
          comment_id: Number(guard.rootId),
          body: `${body.trim()}\n\n${marker}`,
        },
      )
      return { status: 'sent', remoteId: String(int(rec(response.data, 'reply').id, 'reply id')) }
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

/** Resolve one of Rook's finding threads. A lost answer is checked, never sent again. */
export async function resolveThread(
  ctx: Context,
  config: AppConfig,
  repo: Repository,
  guard: ThreadGuard,
  delivery: WriteDelivery,
): Promise<WriteReceipt> {
  checkGuard(guard)
  const checked = checkRepository(repo)
  const { client } = ctx.session(config)
  const scope = { kind: 'installation', installationId: checked.installationId } as const
  return ctx.exclusive(publicationLock(checked, guard.number), async () => {
    const isResolved = async () => {
      const { threads } = await listThreads(ctx, config, checked, guard.number)
      return threads.find((t) => t.id === guard.threadId)?.resolved === true
    }
    if (delivery.reconcileOnly) {
      return (await isResolved())
        ? { status: 'sent', remoteId: guard.threadId }
        : { status: 'missing' }
    }
    const checkedThread = await precheck(ctx, config, checked, guard)
    if ('reason' in checkedThread) {
      return { status: 'stale', reason: checkedThread.reason }
    }
    if (!checkedThread.thread.canResolve) {
      return { status: 'stale', reason: 'not-allowed' }
    }
    if (!(await delivery.beforeWrite())) {
      return { status: 'stale' }
    }
    try {
      const response = await client.write(scope, 'POST /graphql', {
        query: RESOLVE_MUTATION,
        variables: { id: guard.threadId },
      })
      const payload = rec(response.data, 'GraphQL response')
      const thread = optRec(optRec(optRec(payload.data)?.resolveReviewThread)?.thread)
      if (thread?.isResolved === true && thread.id === guard.threadId) {
        return { status: 'sent', remoteId: guard.threadId }
      }
      // GraphQL reports refusals with HTTP 200. Look before deciding what happened.
      const errors = Array.isArray(payload.errors) ? payload.errors.filter(isRec) : []
      if (await isResolved().catch(() => false)) {
        return { status: 'sent', remoteId: guard.threadId }
      }
      return errors.length > 0 ? { status: 'denied' } : { status: 'missing' }
    } catch (error) {
      const refused = refusal(error)
      if (refused) {
        return refused
      }
      return (await isResolved().catch(() => false))
        ? { status: 'sent', remoteId: guard.threadId }
        : { status: 'missing' }
    }
  })
}
