import { hasCompleteCoverage, publishableGap } from '@rook/core'
import type {
  Publication,
  PublishReceipt,
  PullRequest,
  Repository,
  Review,
  ReviewResult,
} from '@rook/core'
import type { Context } from './context'
import { placeDescription } from './description'
import type { SignDescription } from './description'
import { parsePatch } from './diff'
import { AmbiguousError, HttpError, IneligibleError, StaleError, WriteError } from './errors'
import {
  FINDING_MARKER_RE,
  REVIEW_MARKER_RE,
  SUMMARY_MARKER_RE,
  markerId,
  render,
  reviewBody,
} from './render'
import type { AnchorLookup } from './render'
import { appInfo } from './repos'
import type { Params, RawResponse } from './transport'
import { checkPullRequest, checkRepository, int, optRec, optStr, rec, recs } from './validate'
import type { AppConfig, CheckedRepo, Rec } from './validate'

const noAnchor: AnchorLookup = () => undefined
const MAX_LIST_PAGES = 50
const MAX_FILE_PAGES = 30

export function normalizeBody(text: string): string {
  return text.replaceAll(/\r\n?/g, '\n').trimEnd()
}

/** One lock per PR shared by final publication and live progress. */
export function publicationLock(checked: CheckedRepo, number: number): string {
  return `${checked.installationId}:${checked.repositoryId}#${number}`
}

/** Only the authenticated, confirmed one-off action supplies this plan. */
export interface OneTimeApproval {
  signDescription?: SignDescription
  plan: Publication
  onWrite: () => void
  canCreateSummary?: () => Promise<boolean>
}

function eligibleResult(
  repo: Repository,
  review: Review,
  approval?: OneTimeApproval,
): ReviewResult {
  if (approval && (!review.preview || review.phase !== 'completed' || review.error)) {
    throw new IneligibleError('Only a completed private review can be published once')
  }
  if (!approval && review.preview) {
    throw new IneligibleError('Preview reviews are never published')
  }
  if (!approval && (!repo.enabled || !repo.publish)) {
    throw new IneligibleError('Publishing is not enabled for this repository')
  }
  if (review.phase !== 'completed' && review.phase !== 'publishing') {
    throw new IneligibleError(`A review in phase "${review.phase}" cannot be published`)
  }
  const { result } = review
  if (!result) {
    throw new IneligibleError('The review has no result')
  }
  // An automatic review may be posted with a gap it names. An explicit one-time
  // publication still requires a complete review.
  if (!hasCompleteCoverage(result) && (approval || !publishableGap(result))) {
    throw new IneligibleError(
      approval
        ? 'Incomplete reviews are never published'
        : 'This review did not finish and covered too little of the change to post',
    )
  }
  if (review.repo.toLowerCase() !== repo.fullName.toLowerCase()) {
    throw new IneligibleError('The review belongs to a different repository')
  }
  if (review.pr.fork) {
    throw new IneligibleError('Pull requests from forks are not published automatically')
  }
  if (review.pr.draft) {
    throw new IneligibleError('Draft pull requests are not published')
  }
  return result
}

/** The live PR must still be the open, same-repository, non-draft target at exactly these revisions. */
export function assertLive(
  live: Rec,
  checked: CheckedRepo,
  pr: Pick<PullRequest, 'number' | 'base' | 'baseSha' | 'headSha'>,
): void {
  const base = rec(live.base, 'pull base')
  const head = rec(live.head, 'pull head')
  const baseRepo = rec(base.repo, 'pull base repo')
  if (int(baseRepo.id, 'base repo id') !== checked.repositoryId) {
    throw new StaleError('The pull request no longer belongs to this repository')
  }
  if (live.number !== pr.number) {
    throw new StaleError('Unexpected pull request')
  }
  if (live.state !== 'open') {
    throw new IneligibleError('The pull request is not open')
  }
  if (live.draft === true) {
    throw new IneligibleError('The pull request is a draft')
  }
  if (baseRepo.archived === true) {
    throw new IneligibleError('The repository is archived')
  }
  const headRepo = optRec(head.repo)
  if (!headRepo || headRepo.id !== baseRepo.id) {
    throw new IneligibleError('Pull requests from forks are not published automatically')
  }
  if (head.sha !== pr.headSha) {
    throw new StaleError(
      'The pull request has new commits since this review, so it will not be published',
    )
  }
  if (base.ref !== pr.base || base.sha !== pr.baseSha) {
    throw new StaleError(
      'The pull request’s target branch changed or has new commits since this review. Request a new review.',
    )
  }
}

/** Run one write. A definite rejection propagates; an uncertain outcome is reconciled, never retried. */
async function attempt(
  write: () => Promise<RawResponse>,
  landed: () => Promise<boolean>,
  onWrite?: () => void,
): Promise<void> {
  try {
    await write()
    onWrite?.()
  } catch (error) {
    // A definite first-write rejection (e.g. missing app permission) is safe
    // to fix and confirm again. Partial or uncertain writes are not.
    if (!(error instanceof HttpError) || error.uncertain) {
      onWrite?.()
    }
    if (!(error instanceof HttpError) || !error.uncertain) {
      throw error
    }
    let applied: boolean
    try {
      applied = await landed()
    } catch (reconcileError) {
      throw new AmbiguousError(
        'Rook could not confirm whether a GitHub write went through. Check the pull request before trying again.',
        { cause: reconcileError },
      )
    }
    if (applied) {
      return
    }
    throw new WriteError('A GitHub write failed and was not retried', {
      cause: error,
    })
  }
}

export async function publish(
  ctx: Context,
  config: AppConfig,
  repo: Repository,
  review: Review,
  approval?: OneTimeApproval,
  signDescription: SignDescription | undefined = approval?.signDescription,
  canCreateSummary = approval?.canCreateSummary,
): Promise<PublishReceipt> {
  const checked = checkRepository(repo)
  checkPullRequest(review.pr)
  const result = eligibleResult(repo, review, approval)
  const { client } = ctx.session(config)
  const scope = { kind: 'installation', installationId: checked.installationId } as const
  const target = { owner: checked.owner, repo: checked.name }
  const number = review.pr.number

  const list = (route: string, params: Params, maxPages = MAX_LIST_PAGES) =>
    client.paginate(scope, route, { ...target, ...params }, { maxPages })
  const issueComments = () =>
    list('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
      issue_number: number,
    }).then((items) => recs(items, 'comments'))
  const reviews = () =>
    list('GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews', { pull_number: number }).then(
      (items) => recs(items, 'reviews'),
    )
  return ctx.exclusive(publicationLock(checked, number), async (): Promise<PublishReceipt> => {
    // 1. Current PR state, read fresh.
    const checkLive = async () => {
      const response = await client.get(scope, 'GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        ...target,
        pull_number: number,
      })
      const live = rec(response.data, 'pull request')
      assertLive(live, checked, review.pr)
      return { body: live.body }
    }
    const initial = await checkLive()

    // 2. Who we are: only comments by our own bot user count as ours.
    const app = await appInfo(ctx, config)
    const botLogin = `${app.slug}[bot]`.toLowerCase()
    const isBot = (user: unknown): boolean => {
      const u = optRec(user)
      return u?.type === 'Bot' && typeof u.login === 'string' && u.login.toLowerCase() === botLogin
    }
    const summaries = (comments: Array<Rec>) =>
      comments.filter((c) => isBot(c.user) && SUMMARY_MARKER_RE.test(optStr(c.body) ?? ''))
    const hasRunMarker = (items: Array<Rec>) =>
      items.some((r) => {
        if (!isBot(r.user)) {
          return false
        }
        const match = REVIEW_MARKER_RE.exec(optStr(r.body) ?? '')
        return match !== null && match[1] === markerId(review.id)
      })

    // 3. Anchors come from GitHub's own patch for the current head, not from our local diff.
    let anchor: AnchorLookup = noAnchor
    if (result.findings.length > 0) {
      const files = recs(
        await list(
          'GET /repos/{owner}/{repo}/pulls/{pull_number}/files',
          { pull_number: number },
          MAX_FILE_PAGES,
        ),
        'files',
      )
      const index = new Map<string, Map<number, string>>()
      for (const file of files) {
        const name = optStr(file.filename)
        const patch = optStr(file.patch)
        if (name !== undefined && patch !== undefined) {
          index.set(name, parsePatch(patch))
        }
      }
      anchor = (path, line) => index.get(path)?.get(line)
    }
    const rendered = render(
      repo.summaryDisabled
        ? { ...review, result: { ...result, summaryPlacement: 'off', summaryPlaceholder: '' } }
        : review,
      anchor,
      undefined,
      repo.descriptionSummary,
    )
    if (approval) {
      // A stale local anchor must not silently become different public text.
      const { plan } = approval
      if (
        rendered.description !== plan.description ||
        Boolean(rendered.descriptionAtPlaceholder) !== Boolean(plan.descriptionAtPlaceholder) ||
        rendered.body !== plan.body ||
        rendered.comments.length !== plan.comments.length ||
        rendered.comments.some((comment, index) => {
          const expected = plan.comments[index]
          return (
            !expected ||
            expected.path !== comment.path ||
            expected.line !== comment.line ||
            expected.startLine !== comment.startLine ||
            expected.body !== comment.body
          )
        })
      ) {
        throw new StaleError(
          'GitHub’s current patch does not match the confirmed preview. No comments were posted.',
        )
      }
    }
    const summaryBody = normalizeBody(rendered.body)

    // 4. Read everything we need to decide, before any write.
    const existingSummaries = summaries(await issueComments())
    // A previous progress POST may have landed without becoming visible to
    // this list read. Consult its durable intent while still holding the PR lock.
    if (!existingSummaries.length && canCreateSummary && !(await canCreateSummary())) {
      throw new AmbiguousError(
        'A progress comment is still unconfirmed. Check the pull request before posting again.',
      )
    }
    if (existingSummaries.length > 1) {
      throw new AmbiguousError(
        `Found ${existingSummaries.length} Rook summary comments on this pull request, so nothing was written. Remove the duplicates and try again.`,
      )
    }
    const reused = new Map<string, string>()
    let newComments = rendered.comments
    let reviewAlreadyPosted = false
    if (rendered.comments.length > 0) {
      reviewAlreadyPosted = hasRunMarker(await reviews())
      const known = new Map<string, string>()
      const existing = await list('GET /repos/{owner}/{repo}/pulls/{pull_number}/comments', {
        pull_number: number,
      })
      for (const item of recs(existing, 'review comments')) {
        if (!isBot(item.user)) {
          continue
        }
        const match = FINDING_MARKER_RE.exec(optStr(item.body) ?? '')
        if (match) {
          known.set(match[1], match.input.replace(FINDING_MARKER_RE, '').trimEnd())
        }
      }
      newComments = rendered.comments.filter((c) => {
        if (known.has(c.fingerprint)) {
          return false
        }
        // Pre-upgrade threads used only the anchor. Reuse an identical post,
        // not an unrelated scenario, and keep the original receipt for replies.
        if (
          known.get(c.legacyFingerprint) ===
          (c.legacyBody ?? c.body).replace(FINDING_MARKER_RE, '').trimEnd()
        ) {
          reused.set(c.fingerprint, c.legacyFingerprint)
          return false
        }
        return true
      })
    }

    // 5. Writes. Summary first (idempotent), then at most one batched COMMENT review.
    const existingSummary = existingSummaries[0]
    const sameAsTarget = (c: Rec | undefined) =>
      c !== undefined && normalizeBody(optStr(c.body) ?? '') === summaryBody
    if (rendered.description) {
      if (!signDescription) {
        throw new IneligibleError('Missing PR description signer')
      }
      if (initial.body !== null && typeof initial.body !== 'string') {
        throw new IneligibleError('Could not read the current PR description safely')
      }
      const body =
        placeDescription(
          initial.body ?? '',
          rendered.description,
          checked.repositoryId,
          number,
          signDescription,
          {
            placeholders: rendered.placeholders ?? [],
            onlyAtPlaceholder: rendered.descriptionAtPlaceholder === true,
          },
        ) ??
        initial.body ??
        ''
      // Never edit from the stale description that was in the review snapshot.
      // Compare fresh reads under the PR lock and pass any strong validator.
      const current = await checkLive()
      if (current.body !== initial.body) {
        throw new StaleError(
          'The pull request description changed. Check the latest description before publishing.',
        )
      }
      if (body !== current.body) {
        // GitHub rejects conditional headers on this endpoint with a 400, so
        // the two fresh reads under the PR lock are the only race check.
        await attempt(
          () =>
            client.write(scope, 'PATCH /repos/{owner}/{repo}/pulls/{pull_number}', {
              ...target,
              pull_number: number,
              body,
            }),
          async () => (await checkLive()).body === body,
          approval?.onWrite,
        )
      }
    } else if (
      approval &&
      (!sameAsTarget(existingSummary) || (newComments.length > 0 && !reviewAlreadyPosted))
    ) {
      // Recheck the live target under the PR lock after pagination.
      await checkLive()
    }
    if (!sameAsTarget(existingSummary)) {
      const reconcile = async () => {
        const found = summaries(await issueComments())
        if (found.length > 1) {
          throw new AmbiguousError(
            'There is more than one Rook summary comment after this write. Check the pull request.',
          )
        }
        return sameAsTarget(found[0])
      }
      if (existingSummary) {
        await attempt(
          () =>
            client.write(scope, 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', {
              ...target,
              comment_id: int(existingSummary.id, 'comment id'),
              body: summaryBody,
            }),
          reconcile,
          approval?.onWrite,
        )
      } else {
        await attempt(
          () =>
            client.write(scope, 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
              ...target,
              issue_number: number,
              body: summaryBody,
            }),
          reconcile,
          approval?.onWrite,
        )
      }
    }

    if (newComments.length > 0 && !reviewAlreadyPosted) {
      await attempt(
        () =>
          client.write(scope, 'POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews', {
            ...target,
            pull_number: number,
            commit_id: review.pr.headSha,
            body: reviewBody(review, newComments.length),
            event: 'COMMENT',
            comments: newComments.map((c) => ({
              path: c.path,
              line: c.line,
              side: 'RIGHT',
              ...(c.startLine === undefined
                ? null
                : { start_line: c.startLine, start_side: 'RIGHT' }),
              body: c.body,
            })),
          }),
        async () => hasRunMarker(await reviews()),
        approval?.onWrite,
      )
    }
    // Which inline finding became which thread, including ones an earlier run already posted.
    return {
      inline: rendered.comments.map(({ path, line, title, fingerprint }) => ({
        path,
        line,
        title,
        fingerprint: reused.get(fingerprint) ?? fingerprint,
      })),
    }
  })
}
