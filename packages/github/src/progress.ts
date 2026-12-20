import type {
  HostProgress,
  Phase,
  ProgressChannel,
  ProgressDelivery,
  ProgressReceipt,
  Repository,
} from '@rook/core'
import { field } from './client'
import type { Context } from './context'
import { GitHubError, HttpError, IneligibleError, RateLimitError, StaleError } from './errors'
import { assertLive, normalizeBody, publicationLock } from './publish'
import { SUMMARY_MARKER, SUMMARY_MARKER_RE, markerId } from './render'
import { appInfo, appWithWrite } from './repos'
import {
  assertPositiveInt,
  assertSha,
  checkRepository,
  int,
  optRec,
  optStr,
  rec,
  recs,
} from './validate'
import type { AppConfig, CheckedRepo } from './validate'

/** One stable check name. Each run is its own check run, identified by `external_id`. */
export const CHECK_NAME = 'Rook / Code review'

const MAX_COMMENT_PAGES = 50
const MAX_CHECK_PAGES = 5
const HEADING = '## Rook review'
const BANNER_END = '<!-- /rook:progress:v1 -->'
// Only recognized inside bot-owned summary comments. `at` orders runs (epoch ms of createdAt).
const BANNER_RE =
  /\n*<!-- rook:progress:v1 run=([0-9A-Za-z_-]{1,64}) at=(\d{1,16}) state=(live|done) -->[\s\S]*?<!-- \/rook:progress:v1 -->\n*/g

type Outcome = NonNullable<HostProgress['outcome']>
type Conclusion = 'success' | 'neutral' | 'failure' | 'cancelled'

const TERMINAL: ReadonlySet<Phase> = new Set([
  'completed',
  'incomplete',
  'failed',
  'cancelled',
  'superseded',
])

const PHASE_LABEL: Record<Phase, string> = {
  queued: 'Queued',
  preparing: 'Preparing the changes',
  investigating: 'Investigating the changes',
  verifying: 'Verifying possible issues',
  publishing: 'Publishing results',
  completed: 'Finished',
  incomplete: 'Did not complete',
  failed: 'Failed',
  cancelled: 'Cancelled',
  superseded: 'Superseded',
}

const OUTCOME_TEXT: Record<Outcome, string> = {
  success: 'No issues found',
  findings: 'Findings reported',
  incomplete: 'Review incomplete',
  unconfirmed: 'Earlier concerns not confirmed resolved',
  failure: 'Review failed',
  cancelled: 'Review cancelled',
  superseded: 'Superseded by a newer review',
}

const CONCLUSION: Record<Outcome, Conclusion> = {
  success: 'success',
  findings: 'neutral',
  incomplete: 'neutral',
  unconfirmed: 'neutral',
  failure: 'failure',
  cancelled: 'cancelled',
  superseded: 'cancelled',
}

function isTerminal(progress: HostProgress): boolean {
  return TERMINAL.has(progress.phase)
}

/** The reported outcome, or one derived from a terminal phase. Never invents a count. */
function outcomeOf(progress: HostProgress): Outcome | undefined {
  if (progress.outcome) {
    return progress.outcome
  }
  switch (progress.phase) {
    case 'completed':
      return progress.findings === 0 ? 'success' : progress.findings ? 'findings' : 'incomplete'
    case 'incomplete':
      return 'incomplete'
    case 'failed':
      return 'failure'
    case 'cancelled':
      return 'cancelled'
    case 'superseded':
      return 'superseded'
    default:
      return undefined
  }
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

function counts(progress: HostProgress): Array<string> {
  const out: Array<string> = []
  if (progress.files && progress.files.total > 0) {
    out.push(`${progress.files.completed} of ${plural(progress.files.total, 'file')} reviewed`)
  }
  // A processed check may be rejected or still pending. Final outcomes are
  // authoritative, not the number of items the verifier got through.
  if (!isTerminal(progress) && progress.verifications && progress.verifications.total > 0) {
    out.push(
      `${progress.verifications.completed} of ${plural(progress.verifications.total, 'possible issue')} processed`,
    )
  }
  return out
}

function checkOutput(progress: HostProgress): { title: string; summary: string } {
  const outcome = isTerminal(progress) ? outcomeOf(progress) : undefined
  let title = outcome ? OUTCOME_TEXT[outcome] : PHASE_LABEL[progress.phase]
  if (outcome === 'incomplete' && progress.verificationPending) {
    title = 'Verification pending'
  }
  if (outcome === 'findings' && progress.findings !== undefined && progress.findings > 0) {
    title = plural(progress.findings, 'finding')
  }
  if (
    !outcome &&
    progress.phase === 'investigating' &&
    progress.files &&
    progress.files.total > 0
  ) {
    title = `Reviewing changes · ${progress.files.completed} of ${plural(progress.files.total, 'file')} done`
  } else if (
    !outcome &&
    progress.phase === 'verifying' &&
    progress.verifications &&
    progress.verifications.total > 0
  ) {
    title = `Verifying possible issues · ${progress.verifications.completed} of ${progress.verifications.total} done`
  }
  const lines = [
    `Phase: ${outcome === 'incomplete' && progress.verificationPending ? title : PHASE_LABEL[progress.phase]}`,
    ...counts(progress),
  ]
  lines.push(`Commit: \`${progress.pr.headSha.slice(0, 7)}\``)
  return { title, summary: lines.join('\n\n') }
}

function epoch(value: string, what: string): number {
  const ms = Date.parse(value)
  if (typeof value !== 'string' || !Number.isFinite(ms) || ms < 0) {
    throw new GitHubError('invalid_input', `${what} must be an ISO timestamp`)
  }
  return ms
}

// --- comment banner ---------------------------------------------------------

interface Banner {
  run: string
  at: number
  done: boolean
}

function banners(body: string): Array<Banner> {
  return [...body.matchAll(BANNER_RE)].map((m) => ({
    run: m[1],
    at: Number(m[2]),
    done: m[3] === 'done',
  }))
}

/** The body after the summary marker, with every progress banner removed. */
function previousContent(body: string): string {
  return normalizeBody(body).replace(SUMMARY_MARKER_RE, '').replaceAll(BANNER_RE, '\n\n').trim()
}

function bannerText(progress: HostProgress, run: string, at: number, done: boolean): string {
  const sha = progress.pr.headSha.slice(0, 7)
  let line: string
  if (done) {
    const outcome = outcomeOf(progress)
    line = `> Rook stopped reviewing \`${sha}\`. ${outcome ? OUTCOME_TEXT[outcome] : 'Stopped'}.`
  } else {
    line = [
      `> **Rook is reviewing \`${sha}\`** · ${PHASE_LABEL[progress.phase]}`,
      ...counts(progress),
    ]
      .join(' · ')
      .concat('.')
  }
  return `<!-- rook:progress:v1 run=${run} at=${at} state=${done ? 'done' : 'live'} -->\n${line}\n${BANNER_END}`
}

/** Insert one banner, keeping completed content from an earlier run intact below it. */
function withBanner(previous: string, banner: string): string {
  if (previous === '' || previous === HEADING) {
    return `${SUMMARY_MARKER}\n\n${HEADING}\n\n${banner}`
  }
  if (previous.startsWith(`${HEADING}\n`)) {
    const rest = previous.slice(HEADING.length).trim()
    return `${SUMMARY_MARKER}\n\n${HEADING}\n\n${banner}\n\n${rest}`
  }
  return `${SUMMARY_MARKER}\n\n${banner}\n\n${previous}`
}

function withoutBanner(previous: string): string {
  return `${SUMMARY_MARKER}\n\n${previous}`
}

// --- shared plumbing ----------------------------------------------------------

/** Internal early exit from inside the lock; always converted back to a receipt. */
class StopError extends Error {
  readonly receipt: ProgressReceipt
  constructor(receipt: ProgressReceipt) {
    super(receipt.status)
    this.receipt = receipt
  }
}

function stop(receipt: ProgressReceipt): never {
  throw new StopError(receipt)
}

/** Definite permission absence is `unsupported`; anything that may resolve itself is `retry`. */
function receiptFor(error: unknown): ProgressReceipt {
  if (error instanceof StopError) {
    return error.receipt
  }
  if (error instanceof RateLimitError) {
    return { status: 'retry', retryAfterMs: error.retryAfterMs }
  }
  if (error instanceof StaleError || error instanceof IneligibleError) {
    return { status: 'stale' }
  }
  if (error instanceof HttpError) {
    if (error.uncertain || error.status === 409) {
      return { status: 'retry' }
    }
    if (error.status === 401 || error.status === 403) {
      return { status: 'unsupported' }
    }
    if (error.status === 404 || error.status === 410 || error.status === 422) {
      return { status: 'stale' }
    }
  }
  throw error
}

function validate(progress: HostProgress): void {
  if (typeof progress !== 'object' || progress === null) {
    throw new GitHubError('invalid_input', 'Progress is required')
  }
  if (typeof progress.runId !== 'string' || progress.runId === '') {
    throw new GitHubError('invalid_input', 'Run id is required')
  }
  assertPositiveInt(progress.pr.number, 'Pull request number')
  assertSha(progress.pr.headSha, 'Head SHA')
  assertSha(progress.pr.baseSha, 'Base SHA')
  if (typeof progress.pr.base !== 'string' || progress.pr.base === '') {
    throw new GitHubError('invalid_input', 'Base branch is required')
  }
  if (!(progress.phase in PHASE_LABEL)) {
    throw new GitHubError('invalid_input', 'Unknown phase')
  }
  if (progress.outcome !== undefined && !(progress.outcome in CONCLUSION)) {
    throw new GitHubError('invalid_input', 'Unknown outcome')
  }
  for (const pair of [progress.files, progress.verifications]) {
    if (
      pair !== undefined &&
      (!Number.isSafeInteger(pair.completed) ||
        !Number.isSafeInteger(pair.total) ||
        pair.completed < 0 ||
        pair.completed > pair.total)
    ) {
      throw new GitHubError('invalid_input', 'Progress counts are inconsistent')
    }
  }
  if (
    progress.findings !== undefined &&
    (!Number.isSafeInteger(progress.findings) || progress.findings < 0)
  ) {
    throw new GitHubError('invalid_input', 'Findings must be a count')
  }
}

function channelEnabled(repo: Repository, channel: ProgressChannel): boolean {
  if (!repo.enabled || !repo.publish) {
    return false
  }
  return channel === 'check' ? repo.progressChecks !== false : repo.progressComment !== false
}

interface Run {
  ctx: Context
  config: AppConfig
  checked: CheckedRepo
  progress: HostProgress
  delivery: ProgressDelivery
  run: string
  at: number
}

async function guard(delivery: ProgressDelivery): Promise<void> {
  if (!(await delivery.canWrite())) {
    stop({ status: 'stale' })
  }
}

/**
 * Report live progress for one run on one channel. Never throws for expected outcomes: it returns
 * `stale` (nothing to do, or a newer state wins), `retry` (transient or unconfirmed) or
 * `unsupported` (the app lacks permission). Unexpected responses and invalid input still throw.
 */
export async function reportProgress(
  ctx: Context,
  config: AppConfig,
  repo: Repository,
  channel: ProgressChannel,
  progress: HostProgress,
  delivery: ProgressDelivery,
): Promise<ProgressReceipt> {
  const checked = checkRepository(repo)
  validate(progress)
  const at = epoch(progress.createdAt, 'createdAt')
  epoch(progress.updatedAt, 'updatedAt')
  if (!channelEnabled(repo, channel) || progress.pr.fork || progress.pr.draft) {
    return { status: 'stale' }
  }
  const state: Run = { ctx, config, checked, progress, delivery, run: markerId(progress.runId), at }
  try {
    return await ctx.exclusive(publicationLock(checked, progress.pr.number), () =>
      channel === 'check' ? reportCheck(state) : reportComment(state),
    )
  } catch (error) {
    return receiptFor(error)
  }
}

async function liveTarget(s: Run): Promise<'live' | 'stale'> {
  const { client } = s.ctx.session(s.config)
  const response = await client.get(
    { kind: 'installation', installationId: s.checked.installationId },
    'GET /repos/{owner}/{repo}/pulls/{pull_number}',
    { owner: s.checked.owner, repo: s.checked.name, pull_number: s.progress.pr.number },
  )
  try {
    assertLive(rec(response.data, 'pull request'), s.checked, s.progress.pr)
    return 'live'
  } catch (error) {
    if (error instanceof StaleError || error instanceof IneligibleError) {
      return 'stale'
    }
    throw error
  }
}

// --- checks -------------------------------------------------------------------

interface CheckRun {
  id: number
  externalId: string | undefined
  status: string
  conclusion: string | undefined
  startedAt: number | undefined
  title: string | undefined
  summary: string | undefined
}

async function listChecks(s: Run, appId: number): Promise<Array<CheckRun>> {
  const { client } = s.ctx.session(s.config)
  const items = recs(
    await client.paginate(
      { kind: 'installation', installationId: s.checked.installationId },
      'GET /repos/{owner}/{repo}/commits/{ref}/check-runs',
      {
        owner: s.checked.owner,
        repo: s.checked.name,
        ref: s.progress.pr.headSha,
        check_name: CHECK_NAME,
        app_id: appId,
        filter: 'all',
      },
      { extract: field('check_runs'), maxPages: MAX_CHECK_PAGES },
    ),
    'check runs',
  )
  // Pinned to the exact head, our app and our name, whatever the filters returned.
  return items
    .filter(
      (item) =>
        item.name === CHECK_NAME &&
        item.head_sha === s.progress.pr.headSha &&
        optRec(item.app)?.id === appId,
    )
    .map((item) => {
      const output = optRec(item.output)
      const started = optStr(item.started_at)
      return {
        id: int(item.id, 'check run id'),
        externalId: optStr(item.external_id),
        status: optStr(item.status) ?? '',
        conclusion: optStr(item.conclusion),
        startedAt: started === undefined ? undefined : Date.parse(started),
        title: optStr(output?.title),
        summary: optStr(output?.summary),
      }
    })
}

type CheckFields = {
  status: 'queued' | 'in_progress' | 'completed'
  conclusion?: Conclusion
  completed_at?: string
  output: { title: string; summary: string }
}

function checkFields(progress: HostProgress, conclusion?: Conclusion): CheckFields {
  if (conclusion !== undefined) {
    return {
      status: 'completed',
      conclusion,
      completed_at: progress.updatedAt,
      output: checkOutput(progress),
    }
  }
  return {
    status: progress.phase === 'queued' ? 'queued' : 'in_progress',
    output: checkOutput(progress),
  }
}

function terminalConclusion(progress: HostProgress): Conclusion | undefined {
  if (!isTerminal(progress)) {
    return undefined
  }
  const outcome = outcomeOf(progress)
  return outcome ? CONCLUSION[outcome] : 'neutral'
}

function matches(check: CheckRun, fields: CheckFields): boolean {
  return (
    check.status === fields.status &&
    (fields.conclusion === undefined || check.conclusion === fields.conclusion) &&
    check.title === fields.output.title &&
    check.summary === fields.output.summary
  )
}

async function reportCheck(s: Run): Promise<ProgressReceipt> {
  const app = await appWithWrite(s.ctx, s.config, 'checks')
  if (app.permissions.checks !== 'write') {
    return { status: 'unsupported' }
  }
  const { client } = s.ctx.session(s.config)
  const scope = { kind: 'installation', installationId: s.checked.installationId } as const
  const target = { owner: s.checked.owner, repo: s.checked.name }
  const find = async () => {
    const found = (await listChecks(s, app.id)).filter((c) => c.externalId === s.run)
    if (found.length > 1) {
      // Two checks for one run is never our doing; do not pick one to overwrite.
      stop({ status: 'stale' })
    }
    return found[0]
  }
  const patch = async (mine: CheckRun, fields: CheckFields): Promise<ProgressReceipt> => {
    await guard(s.delivery)
    try {
      await client.write(scope, 'PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}', {
        ...target,
        check_run_id: mine.id,
        ...fields,
      })
    } catch (error) {
      if (!(error instanceof HttpError) || !error.uncertain) {
        throw error
      }
      const now = await find()
      return now && matches(now, fields)
        ? { status: 'sent', remoteId: String(now.id) }
        : { status: 'retry' }
    }
    return { status: 'sent', remoteId: String(mine.id) }
  }

  if ((await liveTarget(s)) === 'stale') {
    // Close only our own open check for this exact head. Never create anything for a stale target.
    const mine = await find()
    if (mine && mine.status !== 'completed') {
      const fields = checkFields(
        { ...s.progress, phase: 'superseded', outcome: 'superseded' },
        'cancelled',
      )
      const receipt = await patch(mine, fields)
      if (receipt.status === 'retry') {
        return receipt
      }
    }
    return { status: 'stale' }
  }

  const conclusion = terminalConclusion(s.progress)
  const fields = checkFields(s.progress, conclusion)
  const all = await listChecks(s, app.id)
  const found = all.filter((c) => c.externalId === s.run)
  if (found.length > 1) {
    return { status: 'stale' }
  }
  const mine = found[0]
  if (mine) {
    if (mine.status === 'completed') {
      // A final conclusion is never rewritten, by a late update or a different terminal state.
      return conclusion !== undefined && mine.conclusion === conclusion
        ? { status: 'sent', remoteId: String(mine.id) }
        : { status: 'stale' }
    }
    if (matches(mine, fields)) {
      return { status: 'sent', remoteId: String(mine.id) }
    }
    return patch(mine, fields)
  }
  if (s.delivery.reconcileOnly || s.delivery.remoteId !== undefined) {
    // An earlier create may have landed and is not visible yet. Never POST twice.
    return { status: 'retry' }
  }
  // A check created after a newer run's check would shadow it on the same head.
  if (all.some((c) => c.startedAt !== undefined && c.startedAt > s.at)) {
    return { status: 'stale' }
  }
  await guard(s.delivery)
  if (!(await s.delivery.beforeCreate())) {
    return { status: 'stale' }
  }
  try {
    const response = await client.write(scope, 'POST /repos/{owner}/{repo}/check-runs', {
      ...target,
      name: CHECK_NAME,
      head_sha: s.progress.pr.headSha,
      external_id: s.run,
      started_at: s.progress.createdAt,
      ...fields,
    })
    return {
      status: 'sent',
      remoteId: String(int(rec(response.data, 'check run').id, 'check run id')),
    }
  } catch (error) {
    // Only the POST's own definite rejection releases the reservation. A
    // later rate limit on a reconciliation GET must never do so.
    if (error instanceof RateLimitError) {
      return { status: 'retry', createRefused: true, retryAfterMs: error.retryAfterMs }
    }
    if (error instanceof HttpError && error.status === 409) {
      return { status: 'retry', createRefused: true }
    }

    if (!(error instanceof HttpError) || !error.uncertain) {
      throw error
    }
    const now = await find()
    return now ? { status: 'sent', remoteId: String(now.id) } : { status: 'retry' }
  }
}

// --- live walkthrough comment ---------------------------------------------------

async function reportComment(s: Run): Promise<ProgressReceipt> {
  const { client } = s.ctx.session(s.config)
  const scope = { kind: 'installation', installationId: s.checked.installationId } as const
  const target = { owner: s.checked.owner, repo: s.checked.name }
  const terminal = isTerminal(s.progress)

  if ((await liveTarget(s)) === 'stale') {
    return { status: 'stale' }
  }
  const app = await appInfo(s.ctx, s.config)
  const botLogin = `${app.slug}[bot]`.toLowerCase()
  const summaries = async () =>
    recs(
      await client.paginate(
        scope,
        'GET /repos/{owner}/{repo}/issues/{issue_number}/comments',
        { ...target, issue_number: s.progress.pr.number },
        { maxPages: MAX_COMMENT_PAGES },
      ),
      'comments',
    ).filter((c) => {
      const u = optRec(c.user)
      return (
        u?.type === 'Bot' &&
        typeof u.login === 'string' &&
        u.login.toLowerCase() === botLogin &&
        SUMMARY_MARKER_RE.test(optStr(c.body) ?? '')
      )
    })
  const landed = async (body: string): Promise<ProgressReceipt> => {
    const found = await summaries()
    const hit = found.length === 1 && normalizeBody(optStr(found[0].body) ?? '') === body
    return hit
      ? { status: 'sent', remoteId: String(int(found[0].id, 'comment id')) }
      : { status: 'retry' }
  }

  const found = await summaries()
  if (found.length > 1) {
    // The final publisher refuses duplicates too; an operator must look.
    return { status: 'stale' }
  }
  const existing = found[0]
  const posted = s.delivery.remoteId !== undefined || s.delivery.reconcileOnly

  if (!existing) {
    if (posted || terminal) {
      // Never recreate a removed comment, nor create one just to say a run ended.
      return { status: posted && s.delivery.reconcileOnly ? 'retry' : 'stale' }
    }
    const body = withBanner('', bannerText(s.progress, s.run, s.at, false))
    await guard(s.delivery)
    if (!(await s.delivery.beforeCreate())) {
      return { status: 'stale' }
    }
    try {
      const response = await client.write(
        scope,
        'POST /repos/{owner}/{repo}/issues/{issue_number}/comments',
        { ...target, issue_number: s.progress.pr.number, body },
      )
      return {
        status: 'sent',
        remoteId: String(int(rec(response.data, 'comment').id, 'comment id')),
      }
    } catch (error) {
      // Only the POST's own definite rejection releases the reservation. A
      // later rate limit on a reconciliation GET must never do so.
      if (error instanceof RateLimitError) {
        return { status: 'retry', createRefused: true, retryAfterMs: error.retryAfterMs }
      }
      if (error instanceof HttpError && error.status === 409) {
        return { status: 'retry', createRefused: true }
      }

      if (!(error instanceof HttpError) || !error.uncertain) {
        throw error
      }
      return landed(body)
    }
  }

  const current = normalizeBody(optStr(existing.body) ?? '')
  const id = int(existing.id, 'comment id')
  const present = banners(current)
  const ours = present.some((b) => b.run === s.run)
  if (!ours && (posted || terminal)) {
    // Final publication or a newer run already replaced our banner.
    return { status: 'stale' }
  }
  if (present.some((b) => b.run !== s.run && b.at > s.at)) {
    return { status: 'stale' }
  }
  if (!ours && s.progress.phase === 'publishing') {
    // Too late to announce; the final publication is about to write this comment.
    return { status: 'stale' }
  }
  const previous = previousContent(current)
  let body: string
  if (!terminal) {
    body = withBanner(previous, bannerText(s.progress, s.run, s.at, false))
  } else if (previous === '' || previous === HEADING) {
    // Nothing earlier to restore: say briefly that this run stopped.
    body = withBanner(previous, bannerText(s.progress, s.run, s.at, true))
  } else {
    body = withoutBanner(previous)
  }
  body = normalizeBody(body)
  if (body === current) {
    return { status: 'sent', remoteId: String(id) }
  }
  await guard(s.delivery)
  try {
    await client.write(scope, 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', {
      ...target,
      comment_id: id,
      body,
    })
  } catch (error) {
    if (!(error instanceof HttpError) || !error.uncertain) {
      throw error
    }
    return landed(body)
  }
  return { status: 'sent', remoteId: String(id) }
}
