// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { Review } from '@rook/core'
import { ReviewWorkspace } from './review-workspace'
import type { ReviewActions, WorkspaceTab } from './review-workspace'
import { ReviewTimeline } from './timeline'
import { SCENARIOS, seedReviews, testPublication } from '../test/reviews'
import { installBrowserStubs } from '../test/dom'
import { act, at, makeReview } from '../test/factories'

const actions: ReviewActions = {
  cancel: vi.fn(),
  retry: vi.fn(),
  cancelling: false,
  retrying: false,
}
const NOW = Date.parse('2026-12-13T12:00:00Z')

function seeded(id: string): Review {
  return seedReviews(NOW).find((s) => s.review.id === id)!.review
}

function mount(
  review: Review,
  tab: WorkspaceTab = 'findings',
  extra: Partial<Parameters<typeof ReviewWorkspace>[0]> = {},
) {
  const onTabChange = vi.fn()
  const onViewInDiff = vi.fn()
  const utils = render(
    <ReviewWorkspace
      review={review}
      now={NOW}
      publication={{ data: testPublication(review), isLoading: false }}
      tab={tab}
      onTabChange={onTabChange}
      onViewInDiff={onViewInDiff}
      actions={actions}
      {...extra}
    />,
  )
  return { ...utils, onTabChange, onViewInDiff }
}

beforeEach(() => installBrowserStubs({ desktop: true, wide: false }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const openDiagnostics = () => fireEvent.click(screen.getByRole('tab', { name: 'Diagnostics' }))
describe('ReviewWorkspace', () => {
  it('shows a verified finding with its location and a way into the diff', () => {
    const { onViewInDiff } = mount(seeded('seed-regression'))
    expect(screen.getByRole('heading', { level: 2, name: '1 finding' })).toBeTruthy()
    expect(screen.getByText('Unknown account ids now reach callers as null')).toBeTruthy()
    expect(screen.getAllByText('src/accounts/store.ts:24').length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: /view in diff/i }))
    expect(onViewInDiff).toHaveBeenCalledWith('src/accounts/store.ts', 24)
  })

  it('treats zero findings on a complete run as a good result', () => {
    mount(seeded('seed-clean'))
    expect(screen.getByRole('heading', { level: 2, name: 'No issues found' })).toBeTruthy()
  })

  it('never presents an incomplete run as clean', () => {
    mount(seeded('seed-incomplete'))
    expect(screen.getByRole('heading', { level: 2, name: 'Incomplete review' })).toBeTruthy()
    expect(screen.queryByText('No issues found')).toBeNull()
    expect(screen.getByText(/5,120 of 9,480 changed lines reviewed/i)).toBeTruthy()
    openDiagnostics()
    expect(screen.getByRole('heading', { name: /^Skipped coverage/i })).toBeTruthy()
    expect(screen.getByText(/Over the per-file size limit/)).toBeTruthy()
    // Unknown usage is shown as unknown, not zero.
    expect(screen.getAllByText(/unknown/i).length).toBeGreaterThan(0)
  })

  it('separates unfinished checks from set-aside proposals without claiming skipped coverage', () => {
    const review = seeded('seed-clean')
    const result = review.result!
    mount({
      ...review,
      phase: 'incomplete',
      result: {
        ...result,
        complete: false,
        skipped: [],
        coverage: { ...result.coverage!, unverified: 1 },
        rejected: [
          { title: 'Check this caller', reason: 'Not verified because the request budget ran out' },
          { title: 'Same title', reason: 'Duplicate of another possible issue' },
          { title: 'Same title', reason: 'Ruled out during verification.' },
        ],
      },
    })
    openDiagnostics()
    expect(screen.queryByRole('heading', { name: /^Skipped coverage/i })).toBeNull()
    const waiting = screen.getByRole('heading', { name: /^Verification pending/i }).parentElement!
    const discarded = screen.getByRole('heading', { name: /^Set aside/i }).parentElement!
    expect(within(waiting).getByText('Check this caller')).toBeTruthy()
    expect(within(discarded).queryByText('Check this caller')).toBeNull()
    expect(within(discarded).getAllByText('Same title')).toHaveLength(2)
  })

  it('shows reported coverage for a partial run, open and flagged', () => {
    mount(seeded('seed-incomplete'))
    openDiagnostics()
    expect(screen.getByRole('heading', { name: /^coverage/i })).toBeTruthy()
    expect(screen.getByText('113 of 174')).toBeTruthy()
    expect(screen.getByText('5,120 of 9,480')).toBeTruthy()
    expect(screen.getByText('8 of 14')).toBeTruthy()
    expect(screen.getByText('32,768 tokens')).toBeTruthy()
    expect(screen.getByText(/anything not covered here wasn’t reviewed/i)).toBeTruthy()
  })

  it('keeps coverage quiet and uncertain for a complete run, and omits it when absent', () => {
    const { unmount } = mount(seeded('seed-clean'))
    openDiagnostics()
    expect(screen.getByRole('heading', { name: /^coverage/i })).toBeTruthy()
    expect(screen.getByText(/don’t prove nothing was missed/i)).toBeTruthy()
    unmount()
    const historical = seeded('seed-clean')
    mount({ ...historical, result: { ...historical.result!, coverage: undefined } })
    expect(screen.queryByRole('heading', { name: /^coverage/i })).toBeNull()
  })

  it('explains why an unfinished investigation can have a summary but no credited lines', () => {
    const review = seeded('seed-incomplete')
    const result = review.result!
    mount({
      ...review,
      result: {
        ...result,
        coverage: { ...result.coverage!, reviewedLines: 0, filesCompleted: 0, groupsCompleted: 0 },
        diagnostics: {
          ...result.diagnostics!,
          stops: [
            { stage: 'investigation', code: 'requests' },
            { stage: 'investigation', code: 'tokens' },
          ],
        },
      },
    })
    const notice = screen.getByRole('heading', { name: 'Incomplete review' }).nextElementSibling
      ?.textContent
    expect(notice).toContain('0 of 9,480 changed lines reviewed.')
    expect(notice).toContain('A summary alone')
    expect(notice).toContain('Settings → Review limits')
    expect(notice).not.toContain('model request limit')
  })

  it('says which stage and limit stopped an incomplete run, with the stage breakdown open', () => {
    mount(seeded('seed-incomplete'))
    // The headline names the first reasons in words, not raw codes.
    const headline = screen.getByRole('heading', { level: 2, name: 'Incomplete review' })
    const sub = headline.nextElementSibling?.textContent ?? ''
    expect(sub).toContain('Investigation: too few requests remained for the next step.')
    expect(sub).not.toContain('budget-reserve')
    openDiagnostics()
    expect(screen.getByRole('heading', { name: /^usage by stage/i })).toBeTruthy()
    expect(screen.getByText('Why the review stopped')).toBeTruthy()
    expect(
      screen.getByText('Verification: Rook stopped early to keep budget for the remaining stages.'),
    ).toBeTruthy()
    const list = screen.getByRole('list', { name: 'Usage by stage' })
    const items = within(list).getAllByRole('listitem')
    expect(items.map((li) => li.querySelector('span')!.textContent)).toEqual([
      'Investigation',
      'Cross-file check',
      'Verification',
    ])
    expect(within(items[0]).getByText('40 requests · 2 tool calls')).toBeTruthy()
    // Counts the provider never reported stay unknown rather than zero.
    expect(within(items[0]).getByText('Tokens unknown in / unknown out')).toBeTruthy()
    expect(items[0].hasAttribute('data-stopped')).toBe(true)
    expect(items[1].hasAttribute('data-stopped')).toBe(false)
  })

  it('keeps stage usage in diagnostics for a completed run', () => {
    mount(seeded('seed-regression'))
    openDiagnostics()
    expect(screen.getByRole('heading', { name: /^usage by stage/i })).toBeTruthy()
    expect(screen.queryByText('Why the review stopped')).toBeNull()
    expect(screen.getByText('3 requests · 4 tool calls')).toBeTruthy()
    expect(screen.getByText('Tokens 10,600 in / 972 out')).toBeTruthy()
  })

  it('notes limits reached by a run that still finished', () => {
    const base = seeded('seed-regression')
    mount({
      ...base,
      result: {
        ...base.result!,
        diagnostics: {
          ...base.result!.diagnostics!,
          stops: [{ stage: 'verification', code: 'verifications' }],
        },
      },
    })
    expect(screen.getByRole('heading', { level: 2, name: '1 finding' })).toBeTruthy()
    openDiagnostics()
    expect(screen.getByRole('heading', { name: /^usage by stage/i })).toBeTruthy()
    expect(screen.getByText('Limits reached, but the review finished')).toBeTruthy()
    expect(
      screen.getByText('Verification: the limit on verification checks was reached.'),
    ).toBeTruthy()
  })

  it('omits stage usage for older reviews without diagnostics', () => {
    const clean = seeded('seed-clean')
    expect(clean.result!.diagnostics).toBeUndefined()
    mount(clean)
    expect(screen.queryByRole('heading', { name: /^usage by stage/i })).toBeNull()
    cleanup()
    const old = seeded('seed-incomplete')
    mount({ ...old, result: { ...old.result!, diagnostics: undefined } })
    expect(screen.getByRole('heading', { level: 2, name: 'Incomplete review' })).toBeTruthy()
    expect(screen.getByText(/not a clean result/i)).toBeTruthy()
    expect(screen.queryByRole('heading', { name: /^usage by stage/i })).toBeNull()
    expect(screen.queryByText('Why the review stopped')).toBeNull()
  })

  it('labels live counters by phase: groups while investigating, checks while verifying', () => {
    const base = { activity: [] as Review['activity'] }
    const investigating = makeReview({
      ...base,
      phase: 'investigating',
      activity: [act(1, 1, 'investigating', 'Group 2', { completed: 1, total: 4 })],
    })
    const { unmount } = mount(investigating)
    expect(screen.getByText('1 of 4 groups')).toBeTruthy()
    unmount()
    mount(
      makeReview({
        phase: 'verifying',
        activity: [act(1, 1, 'verifying', 'Check', { completed: 1, total: 4 })],
      }),
    )
    expect(screen.getByText('1 of 4 checked')).toBeTruthy()
  })

  it('shows a failed run as failed with its error', () => {
    const failed = makeReview({
      phase: 'failed',
      error: 'Provider timed out',
      activity: [act(1, 1, 'investigating', 'x')],
    })
    mount(failed)
    expect(screen.getByRole('heading', { level: 2, name: 'The review failed' })).toBeTruthy()
    expect(screen.getAllByText('Provider timed out').length).toBeGreaterThan(0)
  })

  it('offers Cancel while active and Re-run when finished', () => {
    const live = makeReview({
      phase: 'investigating',
      activity: [act(1, 1, 'investigating', 'Read', { tool: 'readFile', path: 'a.ts' })],
    })
    const { unmount } = mount(live)
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }))
    expect(actions.cancel).toHaveBeenCalled()
    unmount()
    mount(seeded('seed-clean'))
    fireEvent.click(screen.getByRole('button', { name: 'Review options' }))
    expect(screen.getByRole('button', { name: /re-run/i, hidden: true })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^cancel/i })).toBeNull()
  })

  it('opens the changed code while review findings are still pending', () => {
    const running = {
      ...seeded('seed-regression'),
      phase: 'investigating' as const,
      result: undefined,
    }
    const { onViewInDiff } = mount(running)
    const changes = screen.getByRole('region', { name: 'Changes under review' })
    fireEvent.click(within(changes).getByRole('button', { name: /accounts\/store\.ts/ }))
    expect(onViewInDiff).toHaveBeenCalledWith('src/accounts/store.ts', 21)
  })

  it('renders the diff with the finding anchored under the added line', () => {
    mount(seeded('seed-regression'), 'diff')
    const diff = screen.getByRole('tabpanel')
    expect(within(diff).getAllByText(/store\.ts/).length).toBeGreaterThan(0)
    const line = diff.querySelector(
      '[data-path="src/accounts/store.ts"][data-line="24"][data-kind="add"]',
    )
    expect(line?.textContent).toContain('return null')
    const note = line
      ?.closest('[data-index]')
      ?.nextElementSibling?.querySelector('[data-diff-finding]')
    expect(note?.textContent).toContain('Unknown account ids now reach callers as null')
  })

  it('previews the GitHub comment without implying anything was posted', () => {
    mount(seeded('seed-regression'), 'github')
    const panel = screen.getByRole('tabpanel')
    expect(within(panel).getByText(/Nothing here has been written to GitHub/)).toBeTruthy()
    expect(within(panel).getAllByText(/never approves/).length).toBeGreaterThan(0)
    expect(within(panel).getByText(/anchors to an added line/)).toBeTruthy()
  })

  it('flags an inline comment whose anchor is not an added line in the diff', () => {
    const base = seeded('seed-regression')
    const pub = {
      body: 'Summary',
      comments: [{ path: 'src/accounts/store.ts', line: 9999, body: 'nope' }],
    }
    render(
      <ReviewWorkspace
        review={base}
        now={NOW}
        publication={{ data: pub, isLoading: false }}
        tab="github"
        onTabChange={() => undefined}
        onViewInDiff={() => undefined}
        actions={actions}
      />,
    )
    expect(screen.getAllByText(/not in diff/).length).toBeGreaterThan(0)
    expect(screen.getByText(/would not anchor to an added line/)).toBeTruthy()
  })

  it('shows loading and error states for the publication', () => {
    const base = seeded('seed-regression')
    const retry = vi.fn()
    render(
      <ReviewWorkspace
        review={base}
        now={NOW}
        publication={{ isLoading: false, error: 'Could not render', retry }}
        tab="github"
        onTabChange={() => undefined}
        onViewInDiff={() => undefined}
        actions={actions}
      />,
    )
    expect(screen.getByText('Could not render')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /try again/i }))
    expect(retry).toHaveBeenCalled()
  })

  it('shows the focus toggle only when the parent supplies it', () => {
    const { unmount } = mount(seeded('seed-regression'))
    expect(screen.queryByRole('button', { name: 'Focus mode' })).toBeNull()
    unmount()
    const onToggleFocus = vi.fn()
    mount(seeded('seed-regression'), 'findings', { onToggleFocus, focused: true })
    const toggle = screen.getByRole('button', { name: 'Exit focus mode' })
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(toggle)
    expect(onToggleFocus).toHaveBeenCalledOnce()
  })

  it('shows repository, PR, privacy, branch and diff size in the header', () => {
    const review = seeded('seed-regression')
    mount(review)
    const header = screen.getByRole('banner')
    expect(within(header).getByText(`#${review.pr.number}`)).toBeTruthy()
    expect(within(header).getByText('Private')).toBeTruthy()
    expect(within(header).getByTitle(/→ main/)).toBeTruthy()
    expect(within(header).getByText('+4')).toBeTruthy()
    expect(within(header).getByText('−4')).toBeTruthy()
    fireEvent.click(within(header).getByRole('button', { name: 'Review options' }))
    expect(screen.getByText('Open pull request on GitHub')).toBeTruthy()
  })

  it('deep-links to a finding and keeps evidence reachable', () => {
    const base = seeded('seed-regression')
    const f = base.result!.findings[0]
    const other = { ...f, title: 'Second finding', severity: 'critical' as const }
    mount({ ...base, result: { ...base.result!, findings: [f, other] } }, 'findings', {
      focusKey: `${f.path}:${f.line}:${f.title}`,
    })
    expect(screen.getByRole('heading', { level: 2, name: '2 findings' })).toBeTruthy()
    expect(screen.getByRole('heading', { level: 3, name: f.title })).toBeTruthy()
    expect(screen.queryByRole('heading', { level: 3, name: 'Second finding' })).toBeNull()
    expect(screen.getByText('2 of 2')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^evidence/i }))
    expect(screen.getByText(/no null check/)).toBeTruthy()
  })

  it('points stopped and clean runs at the next useful tab', () => {
    const cancelled = makeReview({ phase: 'cancelled', activity: [act(1, 1, 'preparing', 'x')] })
    const { onTabChange, unmount } = mount(cancelled)
    expect(screen.getByRole('heading', { level: 2, name: 'Cancelled' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'View activity' }))
    expect(onTabChange).toHaveBeenCalledWith('activity')
    unmount()
    const clean = mount(seeded('seed-clean'))
    fireEvent.click(screen.getByRole('button', { name: 'See reviewed files' }))
    expect(clean.onTabChange).toHaveBeenCalledWith('diff')
  })

  it('keeps only the latest activity in Findings, leaving the full timeline in Activity', () => {
    const live = makeReview({
      phase: 'investigating',
      activity: [act(1, 1, 'investigating', 'Reading a.ts', { tool: 'readFile', path: 'a.ts' })],
    })
    mount(live)
    expect(screen.getByRole('heading', { level: 2, name: 'Review in progress' })).toBeTruthy()
    expect(screen.getByText('Latest activity')).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Activity timeline' })).toBeNull()
    expect(screen.queryByRole('complementary')).toBeNull()
  })

  it('asks the route to change tabs', () => {
    const { onTabChange } = mount(seeded('seed-regression'))
    fireEvent.click(screen.getByRole('tab', { name: /diff/i }))
    expect(onTabChange).toHaveBeenCalledWith('diff')
  })
})

describe('ReviewTimeline (live)', () => {
  it('expands the active phase, groups reads and links verified findings', () => {
    const done = seeded('seed-regression')
    const mid: Review = {
      ...done,
      phase: 'investigating',
      result: undefined,
      activity: done.activity.slice(
        0,
        done.activity.findIndex((a) => a.phase === 'verifying'),
      ),
    }
    const { rerender } = render(<ReviewTimeline review={mid} now={NOW} />)
    expect(screen.getByText('Investigation')).toBeTruthy()
    // Repeated reads are grouped, not listed one by one at the top level.
    expect(screen.getAllByText(/^Read \d+ files?$/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Searched code/).length).toBeGreaterThan(0)
    // Verification has not started; nothing is claimed as confirmed yet.
    expect(screen.queryByText('Confirmed')).toBeNull()

    rerender(<ReviewTimeline review={done} now={NOW} />)
    // One visible end row plus one screen-reader announcement.
    expect(screen.getAllByText('Review complete').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('Nothing was written to GitHub.')).toBeTruthy()
  })

  it('shows confirmed and dropped candidates once verification has a result', () => {
    const review = seeded('seed-regression')
    const onSelect = vi.fn()
    render(<ReviewTimeline review={review} now={NOW} onSelectFinding={onSelect} />)
    // Completed phases are collapsed; open verification.
    fireEvent.click(screen.getByRole('button', { name: /Verification/ }))
    expect(screen.getByText('Confirmed')).toBeTruthy()
    expect(screen.getByText('Dropped')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Unknown account ids/ }))
    expect(onSelect).toHaveBeenCalledWith('src/accounts/store.ts', 24)
  })

  it('shows a retry notice on the active phase', () => {
    const review = makeReview({
      phase: 'investigating',
      activity: [
        act(1, 1, 'investigating', 'Read', { tool: 'readFile', path: 'a.ts' }),
        act(2, 5, 'investigating', 'Provider returned 429, retrying in 6s'),
      ],
    })
    render(<ReviewTimeline review={review} now={Date.parse(at(10))} />)
    expect(screen.getByText('Retrying')).toBeTruthy()
  })

  it('keeps a manual collapse when new activity arrives', () => {
    const base = makeReview({
      phase: 'investigating',
      activity: [act(1, 1, 'investigating', 'Read', { tool: 'readFile', path: 'a.ts' })],
    })
    const { rerender } = render(<ReviewTimeline review={base} now={NOW} />)
    fireEvent.click(screen.getByRole('button', { name: /Investigation/ }))
    const next = {
      ...base,
      activity: [
        ...base.activity,
        act(2, 2, 'investigating', 'Read', { tool: 'readFile', path: 'b.ts' }),
      ],
    }
    rerender(<ReviewTimeline review={next} now={NOW} />)
    expect(
      screen.getByRole('button', { name: /Investigation/ }).getAttribute('aria-expanded'),
    ).toBe('false')
  })
})

describe('scenario fixtures', () => {
  it('keep clean and regression paired on the same change', () => {
    expect(SCENARIOS.regression.diff).toBe(SCENARIOS.clean.diff)
    expect(SCENARIOS.regression.outcome.result?.findings.length).toBe(1)
    expect(SCENARIOS.clean.outcome.result?.findings.length).toBe(0)
  })
})
