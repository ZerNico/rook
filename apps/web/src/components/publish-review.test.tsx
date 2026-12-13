// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { Publication, Review } from '@rook/core'
import { ReviewWorkspace } from './review-workspace'
import type { SeriesViewState, WorkspaceTab } from './review-workspace'
import type { PublishState } from './publish-review'
import { buildDemoPublication, seedReviews } from '../demo/fixtures'
import { parseDiff } from '../lib/diff'
import { installBrowserStubs } from '../test/dom'

const NOW = Date.parse('2026-12-13T12:00:00Z')
const DIGEST = 'a'.repeat(64)
const NEWER = 'b'.repeat(64)

function seeded(id: string, over: Partial<Review> = {}): Review {
  return { ...seedReviews(NOW).find((s) => s.review.id === id)!.review, ...over }
}

const regression = (over: Partial<Review> = {}) => seeded('demo-seed-regression', over)

function plan(review: Review, over: Partial<Publication> = {}): Publication {
  return { ...buildDemoPublication(review)!, confirmation: DIGEST, ...over }
}

function publishState(over: Partial<PublishState> = {}): PublishState {
  return { run: vi.fn(), reset: vi.fn(), pending: false, ...over }
}

interface Props {
  scope?: 'pass' | 'whole'
  review: Review
  publication?: Publication
  publish?: PublishState
  tab?: WorkspaceTab
  seriesView?: SeriesViewState
}

function tree({ review, publication, publish, tab = 'github', seriesView, scope }: Props) {
  return (
    <ReviewWorkspace
      review={review}
      now={NOW}
      publication={{ data: publication, isLoading: false, publish }}
      tab={tab}
      onTabChange={vi.fn()}
      onViewInDiff={vi.fn()}
      actions={{ cancel: vi.fn(), retry: vi.fn(), cancelling: false, retrying: false }}
      seriesView={seriesView}
      scope={scope}
    />
  )
}

function mount(props: Props) {
  const utils = render(tree(props))
  return { ...utils, update: (next: Props) => utils.rerender(tree(next)) }
}

// jsdom has no modal top layer, so queries inside the dialog must include hidden nodes.
const inDialog = (name: RegExp | string) => screen.getByRole('button', { name, hidden: true })
const disabled = (el: HTMLElement) => el.matches(':disabled')
const dialogAlert = () =>
  within(screen.getByRole('dialog', { hidden: true })).getByRole('alert', { hidden: true })
const publishingStatus = () =>
  screen.getAllByRole('status').find((el) => /Publishing to GitHub/.test(el.textContent ?? ''))
const trigger = () => screen.queryByRole('button', { name: 'Publish to GitHub' })
const openDialog = () => fireEvent.click(trigger()!)

beforeEach(() => installBrowserStubs({ desktop: true, wide: false }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('publish eligibility', () => {
  it('offers an explicit publish for a complete private review with a confirmation', () => {
    const review = regression()
    mount({ review, publication: plan(review), publish: publishState() })
    expect(trigger()).toBeTruthy()
    expect(screen.getByText(/One-time publish/)).toBeTruthy()
    // The preview itself is untouched and still says nothing was written.
    expect(screen.getByText(/Nothing here has been written to GitHub/)).toBeTruthy()
  })

  it.each([
    ['has no confirmation', (r: Review) => plan(r, { confirmation: undefined }), {}],
    ['is a draft', plan, { pr: { ...regression().pr, draft: true } }],
    ['is from a fork', plan, { pr: { ...regression().pr, fork: true } }],
    ['is already published', plan, { preview: false }],
    ['is still running', plan, { phase: 'verifying' as const }],
    ['failed', plan, { phase: 'failed' as const }],
  ])('does not offer publishing when the review %s', (_name, build, over) => {
    const review = regression(over)
    mount({ review, publication: build(review), publish: publishState() })
    expect(trigger()).toBeNull()
  })

  it('never offers publishing for an incomplete review, even with a confirmation', () => {
    const review = seeded('demo-seed-incomplete')
    mount({ review, publication: plan(review), publish: publishState() })
    expect(trigger()).toBeNull()
  })

  it('never offers publishing where the route supplies no publish action (demo)', () => {
    const review = regression()
    mount({ review, publication: plan(review) })
    expect(trigger()).toBeNull()
  })
})

describe('confirmation dialog', () => {
  it('names exactly what will be posted and what will not change', () => {
    const review = regression()
    const publication = plan(review)
    mount({ review, publication, publish: publishState() })
    openDialog()
    const dialog = screen.getByRole('dialog', { hidden: true })
    const text = dialog.textContent ?? ''
    expect(within(dialog).getByText('Publish this review to GitHub?')).toBeTruthy()
    expect(text).toContain(review.repo)
    expect(text).toContain(`#${review.pr.number}`)
    expect(text).toContain(review.pr.headSha.slice(0, 7))
    expect(text).toContain(`Up to ${publication.comments.length}`)
    expect(text).toContain('omit duplicate or outdated')
    expect(text).toContain('update its bot comment')
    expect(text).toContain('Rook never approves or requests changes')
    expect(text).toContain('You can’t undo this')
    expect(text).toContain('Automatic posting and repository settings stay as they are')
    expect(inDialog('Publish now')).toBeTruthy()
    expect(inDialog('Cancel')).toBeTruthy()
  })

  it('sends the digest captured when the dialog opened, once', () => {
    const review = regression()
    const publish = publishState()
    mount({ review, publication: plan(review), publish })
    expect(publish.run).not.toHaveBeenCalled()
    openDialog()
    expect(publish.run).not.toHaveBeenCalled()
    fireEvent.click(inDialog('Publish now'))
    expect(publish.run).toHaveBeenCalledTimes(1)
    expect(publish.run).toHaveBeenCalledWith(DIGEST)
  })

  it('refuses to publish if the preview changes while the dialog is open', () => {
    const review = regression()
    const publish = publishState()
    const view = mount({ review, publication: plan(review), publish })
    openDialog()
    view.update({ review, publication: plan(review, { confirmation: NEWER }), publish })
    expect(dialogAlert().textContent).toMatch(/preview changed/i)
    const confirm = inDialog('Publish now')
    expect(disabled(confirm)).toBe(true)
    fireEvent.click(confirm)
    expect(publish.run).not.toHaveBeenCalled()
    // Reopening captures the new digest.
    fireEvent.click(inDialog('Cancel'))
    openDialog()
    fireEvent.click(inDialog('Publish now'))
    expect(publish.run).toHaveBeenCalledWith(NEWER)
  })

  it('also refuses when the plan stops being eligible', () => {
    const review = regression()
    const publish = publishState()
    const view = mount({ review, publication: plan(review), publish })
    openDialog()
    view.update({ review, publication: plan(review, { confirmation: undefined }), publish })
    expect(disabled(inDialog('Publish now'))).toBe(true)
  })

  it('resets an old error when it opens and when it closes', () => {
    const review = regression()
    const publish = publishState({ error: 'Earlier failure' })
    mount({ review, publication: plan(review), publish })
    openDialog()
    expect(publish.reset).toHaveBeenCalledTimes(1)
    fireEvent.click(inDialog('Cancel'))
    expect(publish.reset).toHaveBeenCalledTimes(2)
  })

  it('shows a failed preflight in the dialog and keeps the review private and retryable', () => {
    const review = regression()
    const publish = publishState()
    const view = mount({ review, publication: plan(review), publish })
    openDialog()
    view.update({
      review,
      publication: plan(review),
      publish: { ...publish, error: 'The pull request changed. Review the new preview.' },
    })
    expect(dialogAlert().textContent).toContain('The pull request changed')
    expect(screen.getByText(/Private/)).toBeTruthy()
    expect(disabled(inDialog('Publish now'))).toBe(false)
  })
})

describe('PR description section', () => {
  const SECTION = '## Summary\n\nAdds **retries** to invoice rendering.'
  const withDescription = (review: Review, over: Partial<Publication> = {}) =>
    plan(review, { description: SECTION, ...over })

  it('keeps the comment-only preview and wording when the plan has no description', () => {
    const review = regression()
    mount({ review, publication: plan(review), publish: publishState() })
    expect(screen.getByText('Summary comment')).toBeTruthy()
    expect(screen.queryByText('Bot comment')).toBeNull()
    expect(screen.queryByTestId('description-preview')).toBeNull()
    expect(screen.queryByText(/pull request description/i)).toBeNull()
    openDialog()
    const text = screen.getByRole('dialog', { hidden: true }).textContent ?? ''
    expect(text).not.toMatch(/description/i)
    expect(text).toContain('Rook never approves or requests changes')
  })

  it.each([
    ['an empty description', ''],
    ['a blank description', ' \n '],
  ])('treats %s as absent', (_name, description) => {
    const review = regression()
    mount({ review, publication: plan(review, { description }), publish: publishState() })
    expect(screen.queryByTestId('description-preview')).toBeNull()
    expect(screen.getByText('Summary comment')).toBeTruthy()
  })

  it('shows a separate, labeled description section and labels the bot comment', () => {
    const review = regression()
    mount({ review, publication: withDescription(review), publish: publishState() })
    const section = screen.getByTestId('description-preview')
    expect(screen.getByRole('heading', { name: 'PR description' })).toBeTruthy()
    expect(within(section).getByText('Pull request description')).toBeTruthy()
    expect(within(section).getByText('Rook’s section')).toBeTruthy()
    expect(within(section).getByText('retries').tagName).toBe('STRONG')
    // The description is not the bot comment, and its text never appears in the comment frame.
    expect(screen.getByRole('heading', { name: 'Bot comment' })).toBeTruthy()
    expect(screen.queryByText('Summary comment')).toBeNull()
    expect(screen.getByText(/Update PR description and bot comment/)).toBeTruthy()
    expect(
      screen.getByText(/Only Rook’s own section of the PR description will change/),
    ).toBeTruthy()
    // Raw Markdown is the sanitized section as sent: no markers.
    // Each section has its own format switch.
    const descriptionFormat = screen.getByRole('group', { name: 'Description format' })
    expect(screen.getByRole('group', { name: 'Summary format' })).toBeTruthy()
    fireEvent.click(within(descriptionFormat).getByRole('button', { name: 'Markdown' }))
    expect(section.querySelector('pre')?.textContent).toBe(SECTION)
    expect(screen.getAllByRole('button', { name: 'Rendered', pressed: true })).toHaveLength(1)
  })

  it('names the description edit in the panel and in the publish confirmation', () => {
    const review = regression()
    const publish = publishState()
    mount({ review, publication: withDescription(review), publish })
    expect(screen.getByText(/Update PR description and bot comment/)).toBeTruthy()
    openDialog()
    const dialog = screen.getByRole('dialog', { hidden: true })
    const text = dialog.textContent ?? ''
    expect(text).toContain('Rook adds or replaces its own summary section')
    expect(text).toContain('PR description')
    expect(text).toContain('The rest stays as written')
    expect(text).toContain('Rook never approves or requests changes')
    expect(text).toContain('Automatic posting and repository settings stay as they are')
    // The misleading comment-only summary wording is gone.
    expect(text).not.toContain('Only the summary is posted')
    fireEvent.click(inDialog('Publish now'))
    expect(publish.run).toHaveBeenCalledWith(DIGEST)
  })

  it('refuses to publish if the plan gains or loses the description while the dialog is open', () => {
    const review = regression()
    const publish = publishState()
    const view = mount({ review, publication: plan(review), publish })
    openDialog()
    // Same digest, but the plan now edits the description: a different publish.
    view.update({ review, publication: withDescription(review), publish })
    expect(dialogAlert().textContent).toMatch(/preview changed/i)
    expect(disabled(inDialog('Publish now'))).toBe(true)
    fireEvent.click(inDialog('Publish now'))
    expect(publish.run).not.toHaveBeenCalled()
    // Reopening captures the new plan, with the description edit named.
    fireEvent.click(inDialog('Cancel'))
    openDialog()
    expect(screen.getByRole('dialog', { hidden: true }).textContent).toContain(
      'Rook adds or replaces its own summary section',
    )
    fireEvent.click(inDialog('Publish now'))
    expect(publish.run).toHaveBeenCalledWith(DIGEST)

    view.update({ review, publication: plan(review), publish })
    expect(disabled(inDialog('Publish now'))).toBe(true)
  })

  it('shows no publish action for the description in a demo (no publish action supplied)', () => {
    const review = regression()
    mount({ review, publication: withDescription(review) })
    expect(trigger()).toBeNull()
    expect(screen.getByTestId('description-preview')).toBeTruthy()
  })
})

describe('while publishing', () => {
  it('hides Cancel and Re-run, drops the private badge and blocks a second publish', () => {
    const review = regression()
    const publish = publishState()
    const view = mount({ review, publication: plan(review), publish })
    expect(screen.getByRole('button', { name: 'Review options' })).toBeTruthy()
    openDialog()
    view.update({
      review,
      publication: plan(review),
      publish: { ...publish, pending: true },
    })
    expect(screen.queryByRole('button', { name: /^cancel$/i })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Re-run' })).toBeNull()
    expect(publishingStatus()).toBeTruthy()
    expect(screen.queryByText('Private')).toBeNull()
    expect(screen.queryByText(/Nothing here has been written/)).toBeNull()
    expect(trigger()).toBeNull()
    // The dialog stays up, can't be dismissed and can't be confirmed again.
    expect(disabled(inDialog(/Publish now/))).toBe(true)
    expect(disabled(inDialog('Cancel'))).toBe(true)
  })

  it('hides Cancel for a review the server reports as publishing', () => {
    const review = regression({ phase: 'publishing' })
    mount({ review, publication: plan(review), publish: publishState() })
    expect(screen.queryByRole('button', { name: /^cancel$/i })).toBeNull()
    expect(publishingStatus()).toBeTruthy()
    expect(trigger()).toBeNull()
  })

  it('still offers Cancel for an ordinary running review', () => {
    const review = regression({ phase: 'verifying' })
    mount({ review, publication: plan(review), publish: publishState() })
    expect(screen.getByRole('button', { name: /^cancel$/i })).toBeTruthy()
  })
})

describe('after publishing', () => {
  it('closes the dialog and shows the review as published', () => {
    const review = regression()
    const publish = publishState()
    const view = mount({ review, publication: plan(review), publish })
    openDialog()
    view.update({
      review: { ...review, preview: false },
      publication: plan(review, { confirmation: undefined }),
      publish,
    })
    expect(trigger()).toBeNull()
    expect(screen.queryByRole('dialog', { hidden: true })).toBeNull()
    expect(screen.getAllByText('Published').length).toBeGreaterThan(0)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reports an ambiguous result without offering a retry', () => {
    const review = regression({
      preview: false,
      error: 'GitHub did not confirm the write. Check the pull request before trying again.',
    })
    const publication = plan(review, { confirmation: undefined })
    mount({
      review,
      publication,
      publish: publishState({ error: 'GitHub did not confirm the write. Check GitHub first.' }),
    })
    expect(screen.getByRole('alert').textContent).toContain('Check GitHub first')
    expect(trigger()).toBeNull()
    expect(screen.queryByText('Published')).toBeNull()
  })
})

const final = () =>
  regression({
    series: {
      pass: 3,
      previousId: 'pass-2',
      completedFiles: 6,
      totalFiles: 6,
      reviewedLines: 90,
      priorFindings: 1,
      canContinue: false,
    },
  })

describe('series', () => {
  const EARLIER = `diff --git a/src/billing/invoice.ts b/src/billing/invoice.ts
index 1a2b3c4..5d6e7f8 100644
--- a/src/billing/invoice.ts
+++ b/src/billing/invoice.ts
@@ -40,3 +40,3 @@ export function renderInvoice(order: Order) {
   const account = findAccount(order.accountId)
-  const tier = account.plan
+  const tier = account?.plan ?? 'free'
   return tier
`
  const view = (review: Review): SeriesViewState => ({
    data: { files: [...parseDiff(review.diff), ...parseDiff(EARLIER)], findings: [] },
    loading: false,
    retry: vi.fn(),
  })
  const earlierComment = {
    path: 'src/billing/invoice.ts',
    line: 41,
    body: '**Major** — earlier pass',
  }

  it('anchors an aggregate plan to every pass, even with This pass selected', () => {
    const review = final()
    const base = plan(review, { passes: 3 })
    const publication = { ...base, comments: [...base.comments, earlierComment] }
    const props = { review, publication, publish: publishState(), seriesView: view(review) }
    const utils = mount({ ...props, tab: 'diff' })
    utils.update({ ...props, tab: 'github', scope: 'pass' })
    expect(screen.getByText(/covers all 3 passes of this review/)).toBeTruthy()
    expect(screen.queryByText(/this pass only/i)).toBeNull()
    expect(screen.getAllByText('anchors to an added line')).toHaveLength(2)
    expect(screen.queryByText(/not in diff/)).toBeNull()
    openDialog()
    expect(screen.getByRole('dialog', { hidden: true }).textContent).toContain(
      'Whole review, 3 passes',
    )
  })

  it('does not guess anchors before the whole review loads', () => {
    const review = final()
    const publication = plan(review, { passes: 2, comments: [earlierComment] })
    mount({
      review,
      publication,
      publish: publishState(),
      seriesView: { loading: true, retry: vi.fn() },
    })
    expect(screen.getByText(/Anchors are not checked/)).toBeTruthy()
    expect(screen.queryByText(/not in diff/)).toBeNull()
    expect(screen.queryByText(/would not anchor/)).toBeNull()
  })

  it('keeps the pass-only note for a plan that is only this pass', () => {
    const review = final()
    mount({ review, publication: plan(review), publish: publishState(), seriesView: view(review) })
    expect(screen.getByText(/This preview covers this pass only/)).toBeTruthy()
    expect(screen.queryByText(/covers all/)).toBeNull()
  })
})
