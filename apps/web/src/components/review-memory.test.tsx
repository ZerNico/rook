// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import type { Review, ReviewResult } from '@rook/core'
import { ReviewWorkspace } from './review-workspace'
import { testPublication, seedReviews } from '../test/reviews'
import { installBrowserStubs } from '../test/dom'

const NOW = Date.parse('2026-12-13T12:00:00Z')

function seeded(id: string, over: Partial<Review> = {}): Review {
  return { ...seedReviews(NOW).find((s) => s.review.id === id)!.review, ...over }
}

function mount(review: Review, followUpLink?: React.ReactNode) {
  render(
    <ReviewWorkspace
      review={review}
      now={NOW}
      publication={{ data: testPublication(review), isLoading: false }}
      tab="findings"
      onTabChange={vi.fn()}
      onViewInDiff={vi.fn()}
      actions={{
        cancel: vi.fn(),
        retry: vi.fn(),
        continueReview: vi.fn(),
        cancelling: false,
        retrying: false,
      }}
      followUpLink={followUpLink}
    />,
  )
}

const withResult = (review: Review, over: Partial<ReviewResult>): Review => ({
  ...review,
  result: { ...review.result!, ...over },
})

const followUp = (
  findings: NonNullable<ReviewResult['followUp']>['findings'],
): NonNullable<ReviewResult['followUp']> => ({
  previousId: 'earlier',
  head: 'b'.repeat(40),
  changedFiles: 3,
  impactedFiles: 1,
  reusedFiles: 20,
  findings,
})

const clean = () => seeded('seed-clean')

beforeEach(() => installBrowserStubs({ desktop: true, wide: false }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('GitHub outcome of verified fixes', () => {
  it('never equates addressed with resolved and says what happened to each thread', () => {
    const review = withResult(clean(), {
      followUp: followUp([
        { path: 'src/a.ts', line: 3, title: 'Resolved one', status: 'addressed' },
        { path: 'src/b.ts', line: 4, title: 'Refused one', status: 'addressed' },
        { path: 'src/c.ts', line: 5, title: 'Disputed one', status: 'addressed' },
        { path: 'src/d.ts', line: 6, title: 'Not linked', status: 'addressed' },
      ]),
    })
    mount({
      ...review,
      threads: [
        { index: 0, state: 'resolved' },
        { index: 1, state: 'replied', reason: 'denied' },
        { index: 2, state: 'open', reason: 'disputed' },
      ],
    })
    const panel = screen.getByRole('region', { name: 'Since the previous review' })
    // A thread left open needs a look, so the list starts open.
    expect(
      within(panel)
        .getByRole('button', { name: /Finding lifecycle/ })
        .getAttribute('aria-expanded'),
    ).toBe('true')
    const item = (title: string) =>
      [...panel.querySelectorAll('[data-lifecycle="addressed"] li')]
        .map((li) => li.textContent ?? '')
        .find((text) => text.startsWith(title)) ?? ''
    expect(item('Resolved one')).toContain('Thread resolved. Rook replied with where it checked')
    expect(item('Refused one')).toContain('Reply posted. GitHub didn’t let Rook resolve the thread')
    expect(item('Disputed one')).toContain(
      'Thread left open. The thread stays open because someone replied',
    )
    expect(item('Not linked')).not.toContain('Thread')
  })

  it('shows a paused pull request in the header with how to resume', () => {
    mount({ ...clean(), paused: true })
    const header = document.querySelector('[data-review-header]')?.textContent ?? ''
    expect(header).toContain('Paused')
    expect(header).toContain('Comment /rook resume on GitHub to turn them back on.')
  })
})

describe('follow-up panel', () => {
  it('is absent for a review with no previous review', () => {
    mount(clean())
    expect(screen.queryByRole('region', { name: 'Since the previous review' })).toBeNull()
  })

  it('shows coverage counts and links to the previous review the route supplies', () => {
    mount(
      withResult(clean(), { followUp: followUp([]) }),
      <a href="/reviews/earlier">Open previous review</a>,
    )
    const panel = screen.getByRole('region', { name: 'Since the previous review' })
    for (const [label, value] of [
      ['New changes', '3'],
      ['Impacted', '1'],
      ['Reused', '20'],
    ]) {
      expect(within(panel).getByText(label).nextElementSibling?.textContent).toBe(value)
    }
    expect(within(panel).getByText('bbbbbbb')).toBeTruthy()
    expect(
      within(panel).getByRole('link', { name: 'Open previous review' }).getAttribute('href'),
    ).toBe('/reviews/earlier')
  })

  it('never calls the review clean while earlier concerns are unconfirmed or outdated', () => {
    mount(
      withResult(clean(), {
        findings: [],
        followUp: followUp([
          {
            path: 'src/a.ts',
            line: 3,
            title: 'Leaks the handle',
            status: 'unconfirmed',
            reason: 'Rook ran out of review budget before rechecking it.',
          },
          { path: 'src/b.ts', line: 9, title: 'Race on retry', status: 'outdated' },
          { path: 'src/c.ts', line: 1, title: 'Missing check', status: 'addressed' },
        ]),
      }),
    )
    expect(screen.queryByRole('heading', { name: 'No issues found' })).toBeNull()
    expect(
      screen.getByRole('heading', { name: 'No new issues, earlier findings need a look' }),
    ).toBeTruthy()
    const panel = screen.getByRole('region', { name: 'Since the previous review' })
    expect(panel.textContent).toContain('2 earlier findings need a look')
    expect(panel.textContent).toContain('Rook didn’t confirm they were fixed')

    // Open by default because something is unresolved; each state keeps its own meaning.
    const unconfirmed = panel.querySelector('[data-lifecycle="unconfirmed"]')!
    expect(unconfirmed.textContent).toContain('Leaks the handle')
    expect(unconfirmed.textContent).toContain('src/a.ts:3')
    expect(unconfirmed.textContent).toContain('Not rechecked')
    expect(unconfirmed.textContent).toContain(
      'Rook couldn’t tell whether this was fixed. Check it yourself, then resolve the thread on GitHub.',
    )
    expect(unconfirmed.textContent).toContain('ran out of review budget before rechecking it')
    const outdated = panel.querySelector('[data-lifecycle="outdated"]')!
    expect(outdated.textContent).toMatch(/couldn’t match it/)
    expect(outdated.textContent).toMatch(/resolve the thread on GitHub/)
    expect(panel.querySelector('[data-lifecycle="addressed"]')?.textContent).toContain(
      'Missing check',
    )
  })

  it('distinguishes earlier failures with one title and location', () => {
    const issue = {
      path: 'src/a.ts',
      line: 3,
      title: 'Lookup fails',
      status: 'still-present' as const,
    }
    mount(
      withResult(clean(), {
        findings: [],
        followUp: followUp([
          { ...issue, failureScenario: 'An expired account.' },
          { ...issue, failureScenario: 'A missing cache entry.' },
        ]),
      }),
    )
    const panel = screen.getByRole('region', { name: 'Since the previous review' })
    expect(within(panel).getByText('An expired account.')).toBeTruthy()
    expect(within(panel).getByText('A missing cache entry.')).toBeTruthy()
    expect(panel.textContent).toContain('2 still present')
    expect(screen.queryAllByText(/Rook didn’t confirm/)).toHaveLength(0)
    expect(screen.queryByRole('heading', { name: 'No issues found' })).toBeNull()
  })

  it('may call a review clean once every earlier concern was addressed', () => {
    mount(
      withResult(clean(), {
        findings: [],
        followUp: followUp([{ path: 'src/c.ts', line: 1, title: 'Fixed', status: 'addressed' }]),
      }),
    )
    expect(screen.getByRole('heading', { name: 'No issues found' })).toBeTruthy()
    const panel = screen.getByRole('region', { name: 'Since the previous review' })
    expect(panel.textContent).not.toContain('need a look')
  })
})

describe('change map', () => {
  it('lists area counts and likely contract paths behind a disclosure', async () => {
    mount(
      withResult(seeded('seed-clean'), {
        changeMap: {
          files: 14,
          links: 6,
          contracts: ['packages/api/src/index.ts', 'packages/core/src/schemas.ts'],
          areas: [
            { path: 'apps/web', files: 9 },
            { path: 'packages/api', files: 2 },
          ],
        },
      }),
    )
    screen.getByRole('tab', { name: 'Diagnostics' }).click()
    expect(await screen.findByRole('heading', { name: /Change map/ })).toBeTruthy()
    return screen.findByRole('list', { name: 'Areas' }).then((areas) => {
      expect(within(areas).getByText('apps/web').parentElement?.textContent).toContain('9 files')
      const contracts = screen.getByRole('list', { name: 'Likely contracts' })
      expect(within(contracts).getByText('packages/api/src/index.ts')).toBeTruthy()
    })
  })
})

describe('continuing an incomplete series', () => {
  const series = {
    pass: 2,
    previousId: 'pass-1',
    completedFiles: 5,
    totalFiles: 9,
    reviewedLines: 900,
    priorFindings: 0,
    canContinue: true,
  }

  it('offers only the manual continue, with no automatic budget', () => {
    mount(seeded('seed-incomplete', { series }))
    expect(screen.queryByRole('region', { name: 'Automatic continuation' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Continue review' })).toBeTruthy()
    expect(screen.queryByText(/Continue automatically/)).toBeNull()
  })
})
