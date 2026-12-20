// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { Review } from '@rook/core'
import { ReviewWorkspace } from './review-workspace'
import type { ReviewActions, SeriesViewState, WorkspaceTab } from './review-workspace'
import { REGRESSION_RESULT, seedReviews, testPublication } from '../test/reviews'
import { parseDiff } from '../lib/diff'
import { installBrowserStubs } from '../test/dom'

const NOW = Date.parse('2026-12-13T12:00:00Z')

const series = (
  over: Partial<NonNullable<Review['series']>> = {},
): NonNullable<Review['series']> => ({
  pass: 2,
  previousId: 'pass-1',
  completedFiles: 113,
  totalFiles: 174,
  reviewedLines: 5120,
  priorFindings: 3,
  canContinue: true,
  ...over,
})

function seeded(id: string, over: Partial<Review> = {}): Review {
  return { ...seedReviews(NOW).find((s) => s.review.id === id)!.review, ...over }
}

function mount(review: Review, nav?: Parameters<typeof ReviewWorkspace>[0]['seriesNav']) {
  const actions = {
    cancel: vi.fn(),
    retry: vi.fn(),
    continueReview: vi.fn(),
    cancelling: false,
    retrying: false,
    continuing: false,
  } satisfies ReviewActions
  render(
    <ReviewWorkspace
      review={review}
      now={NOW}
      publication={{ data: testPublication(review), isLoading: false }}
      tab="findings"
      onTabChange={vi.fn()}
      onViewInDiff={vi.fn()}
      actions={actions}
      seriesNav={nav}
    />,
  )
  return actions
}

beforeEach(() => installBrowserStubs({ desktop: true, wide: false }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('review series', () => {
  it('distinguishes unfinished verification from unread files', () => {
    const r = seeded('seed-incomplete', { series: series({ completedFiles: 174 }) })
    const result = r.result!
    const c = result.coverage!
    mount({
      ...r,
      result: {
        ...result,
        diagnostics: undefined,
        skipped: [],
        coverage: {
          ...c,
          filesCompleted: c.filesPlanned,
          groupsCompleted: c.groupsPlanned,
          reviewedLines: c.changedLines,
          unverified: 2,
        },
      },
    })
    const panel = screen.getByRole('region', { name: 'Review series' })
    expect(within(panel).getByText('Verification pending')).toBeTruthy()
    expect(panel.textContent).toContain('2 possible issues')
    expect(panel.textContent).not.toContain('files remaining')
  })

  it('shows whole-series totals apart from this pass’s results', () => {
    mount(seeded('seed-incomplete', { series: series() }))
    const panel = screen.getByRole('region', { name: 'Review series' })
    expect(within(panel).getByText('61 files remaining')).toBeTruthy()
    expect(panel.textContent).toContain('113 of 174 files reviewed')
    expect(screen.queryByText('Incomplete review')).toBeNull()
  })

  it('links to the neighbouring passes the route provides', () => {
    mount(seeded('seed-incomplete', { series: series({ nextId: 'pass-3', canContinue: false }) }), {
      previous: <a href="/reviews/pass-1">Previous pass</a>,
      next: <a href="/reviews/pass-3">Next pass</a>,
    })
    expect(screen.getByRole('link', { name: 'Next pass' }).getAttribute('href')).toBe(
      '/reviews/pass-3',
    )
    expect(screen.queryByRole('button', { name: 'Continue review' })).toBeNull()
  })

  it('says whether continuing will post to GitHub', async () => {
    mount(
      seeded('seed-incomplete', {
        series: series({ pass: 1, previousId: undefined }),
        preview: false,
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Continue review' }))
    expect(
      await screen.findByText(/posts it to GitHub like the original automatic review/),
    ).toBeTruthy()
    cleanup()
    mount(
      seeded('seed-incomplete', {
        series: series({ pass: 1, previousId: undefined }),
        preview: true,
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Continue review' }))
    expect(await screen.findByText(/Nothing is posted to GitHub/)).toBeTruthy()
  })

  it('asks before spending: cancelling the confirmation starts nothing', async () => {
    const actions = mount(seeded('seed-incomplete', { series: series() }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue review' }))
    expect(await screen.findByText('Continue this review?')).toBeTruthy()
    expect(screen.getByText(/Review the remaining changes at/)).toBeTruthy()
    expect(screen.getByText(/fresh budget/)).toBeTruthy()
    expect(screen.getByText(/may charge for this pass/)).toBeTruthy()
    expect(screen.getByText(/If this review started automatically with posting on/)).toBeTruthy()
    expect(actions.continueReview).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel', hidden: true }))
    await waitFor(() => expect(screen.queryByText('Continue this review?')).toBeNull())
    expect(actions.continueReview).not.toHaveBeenCalled()
    expect(actions.retry).not.toHaveBeenCalled()
  })

  it('continues only after confirmation, and exactly once', async () => {
    const actions = mount(seeded('seed-incomplete', { series: series() }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue review' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Start another pass', hidden: true }))
    await waitFor(() => expect(screen.queryByText('Continue this review?')).toBeNull())
    expect(actions.continueReview).toHaveBeenCalledTimes(1)
    expect(actions.retry).not.toHaveBeenCalled()
  })

  it('continues with one plain pass and no token allowance', async () => {
    const actions = mount(seeded('seed-incomplete', { series: series() }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue review' }))
    const confirm = await screen.findByRole('button', { name: 'Start another pass', hidden: true })
    expect(
      screen.queryByRole('switch', { name: 'Continue automatically', hidden: true }),
    ).toBeNull()
    fireEvent.click(confirm)
    expect(actions.continueReview).toHaveBeenCalledWith()
  })

  it('keeps starting over distinct from continuing', async () => {
    const actions = mount(seeded('seed-incomplete', { series: series() }))
    expect(screen.queryByRole('button', { name: 'Re-run' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Review options' }))
    fireEvent.click(await screen.findByText('Start over'))
    expect(actions.retry).not.toHaveBeenCalled()
    const confirm = await screen.findByRole('dialog', { hidden: true })
    expect(confirm.textContent).toContain('provider charges')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Start over', hidden: true }))
    expect(actions.retry).toHaveBeenCalledTimes(1)
    expect(actions.continueReview).not.toHaveBeenCalled()
  })

  it('offers no continuation when the server says the series cannot continue', () => {
    mount(seeded('seed-incomplete', { series: series({ canContinue: false }) }))
    expect(screen.queryByRole('button', { name: 'Continue review' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Review options' }))
    expect(screen.getByText('Start over')).toBeTruthy()
  })

  it('treats an older incomplete run without a series as a normal re-run', () => {
    mount(seeded('seed-incomplete'))
    expect(screen.queryByRole('region', { name: 'Review series' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Continue review' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Review options' }))
    expect(screen.getByText('Re-run')).toBeTruthy()
  })

  it('does not call a pass clean when earlier passes had findings', () => {
    mount(
      seeded('seed-clean', {
        series: series({ completedFiles: 174, canContinue: false, priorFindings: 2 }),
      }),
    )
    expect(
      screen.getByRole('heading', { level: 2, name: 'No new issues in this pass' }),
    ).toBeTruthy()
    expect(screen.queryByText('No issues found')).toBeNull()
    expect(screen.getByText(/Earlier passes in this series reported 2 findings/)).toBeTruthy()
  })

  it('still calls a final pass clean when no pass found anything', () => {
    mount(
      seeded('seed-clean', {
        series: series({ completedFiles: 174, canContinue: false, priorFindings: 0 }),
      }),
    )
    expect(screen.getByRole('heading', { level: 2, name: 'No issues found' })).toBeTruthy()
  })
})

const EARLIER_DIFF = `diff --git a/src/billing/invoice.ts b/src/billing/invoice.ts
index 1a2b3c4..5d6e7f8 100644
--- a/src/billing/invoice.ts
+++ b/src/billing/invoice.ts
@@ -40,3 +40,3 @@ export function renderInvoice(order: Order) {
   const account = findAccount(order.accountId)
-  const tier = account.plan
+  const tier = account?.plan ?? 'free'
   return tier
`

/** A completed final pass with nothing new, plus the whole review's files and findings. */
function finalPass(over: Partial<Review> = {}): Review {
  return seeded('seed-clean', {
    series: series({ completedFiles: 174, canContinue: false, priorFindings: 1 }),
    ...over,
  })
}

function wholeData(review: Review): NonNullable<SeriesViewState['data']> {
  return {
    files: [...parseDiff(review.diff), ...parseDiff(EARLIER_DIFF)],
    findings: REGRESSION_RESULT.findings,
  }
}

function mountSeries(
  review: Review,
  view?: Partial<SeriesViewState>,
  tab: WorkspaceTab = 'findings',
  scope: 'whole' | 'pass' = 'whole',
) {
  const seriesView: SeriesViewState = {
    data: wholeData(review),
    loading: false,
    retry: vi.fn(),
    ...view,
  }
  const onViewInDiff = vi.fn()
  const onTabChange = vi.fn()
  render(
    <ReviewWorkspace
      review={review}
      now={NOW}
      publication={{ data: testPublication(review), isLoading: false }}
      tab={tab}
      onTabChange={onTabChange}
      onViewInDiff={onViewInDiff}
      actions={{ cancel: vi.fn(), retry: vi.fn(), cancelling: false, retrying: false }}
      scope={scope}
      seriesView={seriesView}
    />,
  )
  return { seriesView, onViewInDiff, onTabChange }
}

describe('completed series view', () => {
  it('defaults to the whole review with aggregate findings, counts and diff jumps', () => {
    const { onViewInDiff } = mountSeries(finalPass())
    expect(screen.queryByRole('group', { name: 'Review scope' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Review series' })).toBeNull()
    expect(screen.getByRole('heading', { level: 2, name: '1 finding' })).toBeTruthy()
    expect(screen.getByText('Unknown account ids now reach callers as null')).toBeTruthy()
    expect(screen.queryByText('No new issues in this pass')).toBeNull()
    expect(screen.getByRole('tab', { name: /^Findings\s*1$/ })).toBeTruthy()
    expect(screen.getByRole('tab', { name: /^Diff\s*3$/ })).toBeTruthy()
    // Aggregate line totals: two pass files plus the earlier invoice change.
    const additions = parseDiff(finalPass().diff).reduce((n, f) => n + f.additions, 0) + 1
    expect(screen.getByTitle(/across all passes/).textContent).toContain(`+${additions}`)
    fireEvent.click(screen.getByRole('button', { name: /view in diff/i }))
    expect(onViewInDiff).toHaveBeenCalledWith('src/accounts/store.ts', 24)
  })

  it('shows the selected pass only with a way back to all findings', () => {
    mountSeries(finalPass(), undefined, 'findings', 'pass')
    expect(screen.getByText(/Review details/).textContent).toContain('this pass only')
    expect(screen.getByRole('heading', { name: 'No new issues in this pass' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Show whole review' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: /Diff\s*2/ })).toBeTruthy()
  })
  it('keeps the diff continuous without a permanent scope bar', () => {
    mountSeries(finalPass(), undefined, 'diff')
    expect(screen.getByRole('tab', { name: /Diff\s*3/ })).toBeTruthy()
    expect(screen.getAllByText('src/billing/invoice.ts').length).toBeGreaterThan(0)
    cleanup()
    mountSeries(finalPass(), undefined, 'diff', 'pass')
    expect(screen.queryByText('src/billing/invoice.ts')).toBeNull()
    expect(screen.getByRole('tab', { name: /Diff\s*2/ })).toBeTruthy()
  })
  it('never calls the series clean while the whole review is loading', () => {
    mountSeries(finalPass({ series: series({ canContinue: false, priorFindings: 0 }) }), {
      data: undefined,
      loading: true,
    })
    expect(screen.getByRole('status').textContent).toContain(
      'Loading the whole review. Showing this pass only for now.',
    )
    expect(
      screen.getByRole('heading', { level: 2, name: 'No new issues in this pass' }),
    ).toBeTruthy()
    expect(screen.queryByText('No issues found')).toBeNull()
  })

  it('says the whole review failed to load and retries on request', () => {
    const { seriesView } = mountSeries(finalPass(), {
      data: undefined,
      loading: false,
      error: 'The series could not be assembled.',
    })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('Couldn’t load the whole review. Showing this pass only.')
    expect(alert.textContent).toContain('The series could not be assembled.')
    expect(screen.queryByText('No issues found')).toBeNull()
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(seriesView.retry).toHaveBeenCalledTimes(1)
    // The reader can still choose this pass explicitly, which quiets the failure.
    cleanup()
    mountSeries(finalPass(), { data: undefined, error: 'Unavailable' }, 'findings', 'pass')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('labels the GitHub preview and activity as this pass only', () => {
    mountSeries(finalPass(), undefined, 'github')
    expect(screen.getByText(/This preview covers this pass only/)).toBeTruthy()
    cleanup()
    mountSeries(finalPass(), undefined, 'activity')
    expect(screen.getByText('This activity is from this pass only.')).toBeTruthy()
  })

  it('ignores series data when there is no previous pass', () => {
    mountSeries(finalPass({ series: series({ previousId: undefined, priorFindings: 0 }) }))
    expect(screen.queryByRole('group', { name: 'Review scope' })).toBeNull()
    expect(screen.getByRole('heading', { level: 2, name: 'No issues found' })).toBeTruthy()
  })
  it('keeps earlier findings and the full diff visible when a continuation is incomplete', () => {
    const r = seeded('seed-incomplete', {
      series: series({
        completedFiles: 305,
        totalFiles: 319,
        reviewedLines: 16_969,
        priorFindings: 1,
      }),
    })
    mountSeries(r, { data: { ...wholeData(r), totalLines: 19_805 } })
    expect(screen.getByText('14 files remaining')).toBeTruthy()
    expect(screen.getByText(/2,836 changed lines remaining/)).toBeTruthy()
    expect(screen.getByRole('tab', { name: /Findings\s*1/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /view in diff/i })).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Diagnostics' }))
    expect(screen.getByRole('heading', { name: /Coverage · this pass/ })).toBeTruthy()
  })
})
