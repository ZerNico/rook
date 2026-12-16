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
const auto = (over: Partial<NonNullable<Review['autoContinue']>> = {}) => ({
  maxTotalTokens: 400_000,
  usedTokens: 150_000,
  status: 'active' as const,
  ...over,
})

beforeEach(() => installBrowserStubs({ desktop: true, wide: false }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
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

describe('automatic continuation panel', () => {
  const series = {
    pass: 2,
    previousId: 'pass-1',
    completedFiles: 5,
    totalFiles: 9,
    reviewedLines: 900,
    priorFindings: 0,
    canContinue: true,
  }

  it('is absent for a single-pass review', () => {
    mount(seeded('seed-incomplete'))
    expect(screen.queryByRole('region', { name: 'Automatic continuation' })).toBeNull()
  })

  it('shows budget, reported spend and state, and offers no manual continue while active', () => {
    mount(seeded('seed-incomplete', { series, autoContinue: auto() }))
    const panel = screen.getByRole('region', { name: 'Automatic continuation' })
    expect(panel.getAttribute('data-auto-continue')).toBe('active')
    expect(within(panel).getByText('150,000')).toBeTruthy()
    expect(within(panel).getByText('400,000 tokens')).toBeTruthy()
    expect(panel.textContent).toMatch(/isn’t a hard cap on your bill/)
    expect(screen.queryByRole('button', { name: 'Continue review' })).toBeNull()
  })

  it('reports an unknown spend and a stop as incomplete, and returns the manual continue', () => {
    mount(
      seeded('seed-incomplete', {
        series,
        autoContinue: auto({ usedTokens: null, status: 'unknown' }),
      }),
    )
    const panel = screen.getByRole('region', { name: 'Automatic continuation' })
    expect(panel.textContent).toContain('unknown (not reported)')
    expect(panel.textContent).toContain('Some changes were not reviewed')
    expect(screen.getByRole('button', { name: 'Continue review' })).toBeTruthy()
  })

  it('keeps cancel available on a running budgeted pass', () => {
    const running = seeded('seed-incomplete', {
      phase: 'investigating',
      result: undefined,
      series,
      autoContinue: auto(),
    })
    const cancel = vi.fn()
    render(
      <ReviewWorkspace
        review={running}
        now={NOW}
        publication={{ isLoading: false }}
        tab="findings"
        onTabChange={vi.fn()}
        onViewInDiff={vi.fn()}
        actions={{ cancel, retry: vi.fn(), cancelling: false, retrying: false }}
      />,
    )
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' })
    expect(button.disabled).toBe(false)
    button.click()
    expect(cancel).toHaveBeenCalledTimes(1)
  })
})
