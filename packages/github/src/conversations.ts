import type { Repository, ThreadHistory, ThreadReply } from '@rook/core'
import { accessChecks, parseCommand, proseLines } from './commands'
import type { Context } from './context'
import { GitHubError } from './errors'
import { clean, inlineText } from './markdown'
import { FINDING_MARKER_RE } from './render'
import { botMatcher } from './replies'
import { appInfo } from './repos'
import { checkRepository, int, isLogin, optRec, optStr, recs } from './validate'
import type { AppConfig, CheckedRepo, Rec } from './validate'

const MAX_REPO_PAGES = 20
const MAX_PULL_PAGES = 10
/** Plausible association before spending a permission lookup on the real role. */
const PLAUSIBLE_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])
/** The hidden marker that ends Rook's answer in a thread. The key is the durable action ID. */
export const ANSWER_MARKER_RE = /<!-- rook:answer:v1 key=([0-9a-f]{32}) -->\s*$/
/** Longest answer Rook posts, escaped and with its note, well within GitHub's reply limit. */
const MAX_ANSWER = 1900
/** Longest message Rook keeps from a thread for an answer. */
const MAX_MESSAGE = 1000

function pullNumber(url: unknown, checked: CheckedRepo): number | undefined {
  if (typeof url !== 'string') {
    return undefined
  }
  const match = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d{1,12})$/.exec(url)
  if (
    !match ||
    match[1].toLowerCase() !== checked.owner.toLowerCase() ||
    match[2].toLowerCase() !== checked.name.toLowerCase()
  ) {
    return undefined
  }
  return Number(match[3])
}

const idOf = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : undefined

/**
 * Who a reply speaks to. `mentioned` is Rook's handle in live prose. `others` is any other
 * @login there, which keeps Rook quiet when people talk to each other.
 */
export function addressees(body: string, slug: string): { mentioned: boolean; others: boolean } {
  const handle = slug.toLowerCase()
  let mentioned = false
  let others = false
  for (const line of proseLines(body)) {
    for (const match of line.matchAll(
      /(?:^|[^\w`])@([a-z0-9](?:[a-z0-9-]{0,38})(?:\[bot\])?)\b/gi,
    )) {
      const login = match[1].toLowerCase().replace(/\[bot\]$/, '')
      if (login === handle) {
        mentioned = true
      } else {
        others = true
      }
    }
  }
  return { mentioned, others }
}

/** The comments of one thread in order, from a PR's review comment list. */
function threadOf(comments: Array<Rec>, rootId: string): Array<Rec> {
  return comments
    .filter((c) => idOf(c.id) === rootId || idOf(c.in_reply_to_id) === rootId)
    .sort(
      (a, b) =>
        Date.parse(optStr(a.created_at) ?? '') - Date.parse(optStr(b.created_at) ?? '') ||
        Number(a.id) - Number(b.id),
    )
}

async function pullComments(ctx: Context, config: AppConfig, checked: CheckedRepo, number: number) {
  const { client } = ctx.session(config)
  const scope = { kind: 'installation', installationId: checked.installationId } as const
  return recs(
    await client.paginate(
      scope,
      'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments',
      { owner: checked.owner, repo: checked.name, pull_number: number },
      { maxPages: MAX_PULL_PAGES },
    ),
    'review comments',
  )
}

/** The root of a thread, if Rook started it for a finding: its fingerprint. */
function rookRoot(root: Rec | undefined, isBot: (user: unknown) => boolean) {
  if (!root || !isBot(root.user) || idOf(root.in_reply_to_id) !== undefined) {
    return undefined
  }
  return FINDING_MARKER_RE.exec(optStr(root.body) ?? '')?.[1]
}

/**
 * People's replies in Rook's finding threads, addressed to Rook. A reply counts when it mentions
 * Rook's handle, or when the comment right before it is Rook's and it mentions nobody else.
 * Commands, bots, edits and people without write access never count.
 */
export async function threadReplies(
  ctx: Context,
  config: AppConfig,
  repo: Repository,
  since: string,
): Promise<{ replies: Array<ThreadReply>; complete: boolean }> {
  const checked = checkRepository(repo)
  const sinceMs = typeof since === 'string' ? Date.parse(since) : Number.NaN
  if (Number.isNaN(sinceMs)) {
    throw new GitHubError('invalid_input', 'since must be an ISO timestamp')
  }
  const { client } = ctx.session(config)
  const scope = { kind: 'installation', installationId: checked.installationId } as const
  const app = await appInfo(ctx, config)
  const isBot = botMatcher(app.slug)
  // One repository-wide request, not one per pull request.
  const comments = recs(
    await client.paginate(
      scope,
      'GET /repos/{owner}/{repo}/pulls/comments',
      {
        owner: checked.owner,
        repo: checked.name,
        since: new Date(sinceMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
        sort: 'created',
        direction: 'asc',
      },
      { maxPages: MAX_REPO_PAGES, cache: true },
    ),
    'review comments',
  )
  const candidates: Array<{ comment: Rec; number: number; at: number }> = []
  const seen = new Set<string>()
  for (const comment of comments) {
    const user = optRec(comment.user)
    const login = optStr(user?.login)
    const createdAt = optStr(comment.created_at)
    const body = optStr(comment.body)
    const id = idOf(comment.id)
    if (!user || !login || !createdAt || body === undefined || !id || seen.has(id)) {
      continue
    }
    // Bots never start a conversation, including Rook itself.
    if (user.type !== 'User' || !isLogin(login) || idOf(comment.in_reply_to_id) === undefined) {
      continue
    }
    const at = Date.parse(createdAt)
    if (Number.isNaN(at) || at < sinceMs) {
      continue
    }
    // An edit later isn't a new message.
    const updated = Date.parse(optStr(comment.updated_at) ?? createdAt)
    if (!Number.isNaN(updated) && updated - at > 1000) {
      continue
    }
    if (!PLAUSIBLE_ASSOCIATIONS.has(String(comment.author_association))) {
      continue
    }
    // Commands belong in the conversation tab. A reply that is only a command isn't a question.
    if (parseCommand(body, app.slug, ctx.deps.aliases) || !clean(body).trim()) {
      continue
    }
    const number = pullNumber(comment.pull_request_url, checked)
    if (number === undefined) {
      continue
    }
    seen.add(id)
    candidates.push({ comment, number, at })
  }
  if (candidates.length === 0) {
    return { replies: [], complete: true }
  }
  const { isMaintainer, isOpenPull } = accessChecks(ctx, config, checked)
  const threads = new Map<number, Array<Rec> | 'closed' | 'unreadable' | 'too-long'>()
  const found: Array<ThreadReply & { at: number; order: number }> = []
  let complete = true
  for (const { comment, number, at } of candidates) {
    const body = optStr(comment.body) ?? ''
    const { mentioned, others } = addressees(body, app.slug)
    const user = optRec(comment.user)
    const login = optStr(user?.login) ?? ''
    const actorId = idOf(user?.id)
    const id = String(int(comment.id, 'comment id'))
    const rootId = idOf(comment.in_reply_to_id)
    if (!actorId || !rootId) {
      continue
    }
    // One thread Rook can't read never holds up the others. A pull request with more comments than
    // Rook reads is left out for good. Anything else is looked at again on the next poll.
    let list = threads.get(number)
    if (!list) {
      try {
        list = (await isOpenPull(number))
          ? await pullComments(ctx, config, checked, number)
          : 'closed'
      } catch (error) {
        const tooLong = error instanceof GitHubError && error.code === 'pagination_limit'
        list = tooLong ? 'too-long' : 'unreadable'
        complete &&= tooLong
      }
      threads.set(number, list)
    }
    if (typeof list === 'string') {
      continue
    }
    const thread = threadOf(list, rootId)
    const fingerprint = rookRoot(thread[0], isBot)
    const index = thread.findIndex((c) => idOf(c.id) === id)
    if (!fingerprint || idOf(thread[0]?.id) !== rootId || index < 1) {
      continue
    }
    const followsRook = isBot(thread[index - 1]?.user) && !others
    if (!mentioned && !followsRook) {
      continue
    }
    let allowed: boolean
    try {
      allowed = await isMaintainer(login)
    } catch {
      complete = false
      continue
    }
    if (!allowed) {
      continue
    }
    found.push({
      id,
      number,
      rootId,
      fingerprint,
      createdAt: optStr(comment.created_at) ?? '',
      actorId,
      login,
      mentioned,
      followsRook,
      at,
      order: Number(id),
    })
  }
  // Same-second comments keep GitHub's numeric order. IDs are safe integers (`int` checks).
  return {
    replies: found
      .sort((a, b) => a.at - b.at || a.order - b.order)
      .map(({ at: _at, order: _order, ...reply }) => reply),
    complete,
  }
}

/** Visible text of a comment: no hidden markers or HTML comments, plain and bounded. */
function visible(body: string): string {
  const text = clean(body.replaceAll(/<!--[\s\S]*?(?:-->|$)/g, '')).trim()
  return Array.from(text).length > MAX_MESSAGE
    ? `${Array.from(text).slice(0, MAX_MESSAGE).join('')}…`
    : text
}

/**
 * One thread up to and including `replyId`, oldest first. Only Rook's comments and those whose
 * authors have write access now. Undefined when the reply is gone, edited, its author lost write
 * access, or the thread no longer starts with Rook's finding comment.
 */
export async function threadMessages(
  ctx: Context,
  config: AppConfig,
  repo: Repository,
  number: number,
  rootId: string,
  replyId: string,
): Promise<ThreadHistory | undefined> {
  const checked = checkRepository(repo)
  if (!Number.isSafeInteger(number) || number < 1 || !/^\d{1,20}$/.test(rootId)) {
    throw new GitHubError('invalid_input', 'Invalid thread')
  }
  const app = await appInfo(ctx, config)
  const isBot = botMatcher(app.slug)
  const thread = threadOf(await pullComments(ctx, config, checked, number), rootId)
  const index = thread.findIndex((c) => idOf(c.id) === replyId)
  const reply = thread[index]
  if (!rookRoot(thread[0], isBot) || index < 1 || !reply) {
    return undefined
  }
  const created = Date.parse(optStr(reply.created_at) ?? '')
  const updated = Date.parse(optStr(reply.updated_at) ?? optStr(reply.created_at) ?? '')
  if (Number.isNaN(created) || updated - created > 1000) {
    return undefined
  }
  // Text from people without write access never reaches the model, so it can't teach Rook.
  const { isMaintainer } = accessChecks(ctx, config, checked)
  const allowed = async (c: Rec) => {
    if (isBot(c.user)) {
      return true
    }
    const user = optRec(c.user)
    const login = optStr(user?.login)
    return user?.type === 'User' && isLogin(login) && (await isMaintainer(login))
  }
  if (!(await allowed(reply))) {
    return undefined
  }
  const history: ThreadHistory = { messages: [], withheld: 0 }
  for (const c of thread.slice(0, index + 1)) {
    if (!(await allowed(c))) {
      history.withheld++
      continue
    }
    history.messages.push({
      rook: isBot(c.user),
      login: optStr(optRec(c.user)?.login) ?? 'someone',
      text: visible(optStr(c.body) ?? ''),
      createdAt: optStr(c.created_at) ?? '',
    })
  }
  return history
}

/**
 * Rook's answer as GitHub Markdown. The model's words can't mention anyone, link out, embed media,
 * add HTML or forge a marker. Rook's own closing note is plain text it wrote itself.
 */
export function answerBody(text: string, note?: string): string {
  const room = MAX_ANSWER - (note ? note.length + 2 : 0)
  // Escaping can make text several times longer. Cut the model's words before escaping, by
  // the most that still fits once escaped, so the reply never breaks an escape or a code span.
  let low = 0
  let high = Math.min(Array.from(text).length, room)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (inlineText(text, mid).length <= room) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  const answer = inlineText(text, low)
  return note ? `${answer}\n\n${note}` : answer
}
