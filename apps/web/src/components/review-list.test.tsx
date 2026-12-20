// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { ReviewList, filterReviews, findingTotal, needsAttention, rowStatus } from './review-list'
import { installBrowserStubs } from '../test/dom'
import { act, makeReview } from '../test/factories'

beforeEach(() => {
  installBrowserStubs()
  // jsdom has no layout engine; the list only asks the browser to reveal the selected row.
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const NOW = Date.parse('2026-12-13T10:05:00Z')

const series = (priorFindings: number) => ({
  pass: 2,
  previousId: 'pass-1',
  completedFiles: 10,
  totalFiles: 10,
  reviewedLines: 100,
  priorFindings,
  canContinue: false,
})

const reviews = [
  makeReview({
    id: 'live',
    phase: 'verifying',
    pr: { ...makeReview().pr, number: 7, title: 'Live change' },
    activity: [act(1, 1, 'verifying', 'Checking candidate', { completed: 1, total: 3 })],
  }),
  makeReview({
    id: 'bad',
    phase: 'failed',
    error: 'Provider timed out',
    pr: { ...makeReview().pr, number: 8, title: 'Broken run' },
  }),
  makeReview({
    id: 'ok',
    phase: 'completed',
    pr: { ...makeReview().pr, number: 9, title: 'Finished' },
    result: {
      summary: '',
      walkthrough: [],
      findings: [],
      rejected: [],
      skipped: [],
      complete: true,
      usage: { inputTokens: 1, outputTokens: 1, toolCalls: 0 },
    },
  }),
]

function mount(overrides: Partial<Parameters<typeof ReviewList>[0]> = {}) {
  return render(
    <ReviewList
      reviews={reviews}
      now={NOW}
      query=""
      onQueryChange={() => undefined}
      filter="all"
      onFilterChange={() => undefined}
      renderItem={(r, content, s) => (
        <button type="button" className={s.className} data-selected={s.selected}>
          {content}
        </button>
      )}
      {...overrides}
    />,
  )
}

const tone = (text: string) => screen.getByText(text).closest('span[title]')?.className ?? ''

describe('ReviewList', () => {
  it('shows the live phase detail with a real count, and honest outcomes for finished runs', () => {
    mount()
    expect(screen.getByText('Checking candidate')).toBeTruthy()
    expect(screen.getByText('1/3 checks')).toBeTruthy()
    expect(screen.getByText('Provider timed out')).toBeTruthy()
    expect(screen.getByText('No findings')).toBeTruthy()
  })

  it('distinguishes live and finished reviews', () => {
    mount()
    const list = within(screen.getByRole('list', { name: 'Reviews' }))
    expect(list.getByText('Reviewing')).toBeTruthy()
    expect(list.getByText('Done')).toBeTruthy()
  })

  it('filters by search text and by status', () => {
    expect(filterReviews(reviews, 'broken', 'all').map((r) => r.id)).toEqual(['bad'])
    expect(filterReviews(reviews, '#9', 'all').map((r) => r.id)).toEqual(['ok'])
    expect(filterReviews(reviews, '', 'active').map((r) => r.id)).toEqual(['live'])
    expect(filterReviews(reviews, '', 'attention').map((r) => r.id)).toEqual(['bad'])
  })

  it('reports search and filter changes, and clears with Escape', async () => {
    const onQueryChange = vi.fn()
    const onFilterChange = vi.fn()
    mount({ query: 'x', onQueryChange, onFilterChange })
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'abc' } })
    expect(onQueryChange).toHaveBeenCalledWith('abc')
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' })
    expect(onQueryChange).toHaveBeenCalledWith('')
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' })
    fireEvent.click(await screen.findByRole('option', { hidden: true, name: /Needs attention/ }))
    expect(onFilterChange).toHaveBeenCalledWith('attention')
  })

  it('renders an empty state and a no-match state differently', () => {
    const { unmount } = mount({ reviews: [], empty: <p>Nothing yet</p> })
    expect(screen.getByText('Nothing yet')).toBeTruthy()
    unmount()
    mount({ query: 'zzz' })
    expect(screen.getByText('No reviews match.')).toBeTruthy()
  })

  it('marks the selected row', () => {
    const { container } = mount({ selectedId: 'ok' })
    expect(container.querySelector('[data-selected="true"]')?.textContent).toContain('Finished')
  })

  it('pins running reviews first and counts each group from what is shown', () => {
    mount()
    const list = within(screen.getByRole('list', { name: 'Reviews' }))
    const labels = list.getAllByText(/^(Needs attention|Reviewing|Done)$/)
    expect(labels.map((l) => l.textContent)).toEqual(['Reviewing', 'Done'])
    expect(labels[0]?.nextElementSibling?.textContent).toBe('1')
    expect(labels[1]?.nextElementSibling?.textContent).toBe('2')
    expect(list.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      expect.stringContaining('Live change'),
      expect.stringContaining('Broken run'),
      expect.stringContaining('Finished'),
    ])
    expect(screen.getByRole('status').textContent).toBe('3 reviews shown')
  })

  it('shows the PR, repo, author, duration and last update on each row', () => {
    mount({
      reviews: [
        makeReview({
          id: 'done',
          phase: 'completed',
          createdAt: '2026-12-13T09:00:00.000Z',
          updatedAt: '2026-12-13T09:02:05.000Z',
          pr: { ...makeReview().pr, number: 31, title: 'Tighten cache keys', author: 'hubot' },
          result: {
            summary: '',
            walkthrough: [],
            findings: [
              {
                path: 'a.ts',
                line: 1,
                title: 'x',
                severity: 'critical',
                explanation: '',
                failureScenario: '',
                evidence: [],
              },
              {
                path: 'b.ts',
                line: 2,
                title: 'y',
                severity: 'minor',
                explanation: '',
                failureScenario: '',
                evidence: [],
              },
            ],
            rejected: [],
            skipped: [],
            complete: true,
            usage: { inputTokens: 1, outputTokens: 1, toolCalls: 0 },
          },
        }),
      ],
    })
    const row = within(screen.getByRole('listitem'))
    expect(row.getByText('Tighten cache keys')).toBeTruthy()
    expect(row.getByText('acme/widgets')).toBeTruthy()
    expect(row.getByText('#31')).toBeTruthy()
    expect(row.getByText('hubot')).toBeTruthy()
    expect(row.getByText('2 findings')).toBeTruthy()
    expect(screen.getByText('Done').nextElementSibling?.textContent).toBe('1')
    expect(row.getByText('1 critical · 1 minor')).toBeTruthy()
    expect(row.getByText('2m 05s')).toBeTruthy()
    const updated = row.getByText('1h ago')
    expect(updated.tagName).toBe('TIME')
    expect(updated.getAttribute('datetime')).toBe('2026-12-13T09:02:05.000Z')
  })

  it('keeps a still-present earlier finding in the attention list even without a new report', () => {
    const r = makeReview({
      phase: 'completed',
      result: {
        ...reviews[2].result!,
        followUp: {
          previousId: 'prior',
          head: 'b'.repeat(40),
          changedFiles: 1,
          impactedFiles: 0,
          reusedFiles: 0,
          findings: [{ path: 'x.ts', line: 2, title: 'Still broken', status: 'still-present' }],
        },
      },
    })
    expect(rowStatus(r)).toBe('Earlier finding still present')
    expect(needsAttention(r)).toBe(true)
  })

  it('counts a live run by its elapsed time, not its last update', () => {
    mount({ reviews: reviews.slice(0, 1) })
    // Created 10:00:00, now 10:05:00.
    expect(screen.getByText('5m 00s')).toBeTruthy()
  })

  it('treats a publication failure on a completed run as needing attention', () => {
    const published = makeReview({
      id: 'pub',
      phase: 'completed',
      error: 'GitHub rejected the review',
      pr: { ...makeReview().pr, number: 10, title: 'Posted badly' },
    })
    const all = [...reviews, published]
    expect(filterReviews(all, '', 'attention').map((r) => r.id)).toEqual(['bad', 'pub'])
    expect(needsAttention(published)).toBe(true)
    expect(needsAttention(reviews[2])).toBe(false)

    mount({ reviews: all })
    const row = within(screen.getByText('Posted badly').closest('li')!)
    expect(row.getByText('Check publication')).toBeTruthy()
    expect(row.getByText('GitHub rejected the review')).toBeTruthy()
    expect(screen.getByText('Done').nextElementSibling?.textContent).toBe('3')
    expect(screen.getByRole('combobox', { name: 'Filter reviews: All 4' })).toBeTruthy()
  })
  it('exposes the selected filter and matching count', () => {
    mount({ filter: 'active' })
    expect(screen.getByRole('combobox', { name: 'Filter reviews: Active 1' })).toBeTruthy()
  })

  it('names a failed run for assistive tech and keeps long errors in a title', () => {
    mount()
    const status = screen.getByText('Provider timed out')
    expect(status.textContent).toBe('Failed: Provider timed out')
    expect(status.getAttribute('title')).toBe('Provider timed out')
  })

  it('moves from search into the list with ArrowDown', () => {
    mount({
      renderItem: (r, content, s) => (
        <a href={`/reviews/${r.id}`} className={s.className}>
          {content}
        </a>
      ),
    })
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'ArrowDown' })
    expect(document.activeElement?.getAttribute('href')).toBe('/reviews/live')
  })

  it('brings the selected review into view and returns to the top for a new search', () => {
    const scrollIntoView = vi.mocked(Element.prototype.scrollIntoView)
    const { rerender } = mount({ selectedId: 'bad' })
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    const scroller = screen.getByRole('list', { name: 'Reviews' }).parentElement!
    scroller.scrollTop = 120
    rerender(
      <ReviewList
        reviews={reviews}
        selectedId="bad"
        now={NOW}
        query="fin"
        onQueryChange={() => undefined}
        filter="all"
        onFilterChange={() => undefined}
        renderItem={(r, content, s) => (
          <button type="button" className={s.className}>
            {content}
          </button>
        )}
      />,
    )
    expect(scroller.scrollTop).toBe(0)
  })

  it('gives the repository and number their own room and wraps the status instead of squeezing them', () => {
    mount({ reviews: reviews.slice(1, 2) })
    const repo = screen.getByText('acme/widgets')
    const number = screen.getByText('#8')
    // Both sit in one group that can grow to the row; the number never shrinks or truncates.
    expect(repo.parentElement).toBe(number.parentElement)
    expect(repo.className).toContain('truncate')
    expect(number.className).toContain('shrink-0')
    expect(repo.parentElement?.parentElement?.className).toContain('flex-wrap')
  })

  it('draws no pass number, run counter or footer, yet still says them to assistive technology', () => {
    const r = makeReview({
      id: 'passed',
      phase: 'incomplete',
      pr: { ...makeReview().pr, number: 50, title: 'Second pass' },
      series: series(0),
    })
    mount({ reviews: [r], runs: new Map([['passed', 3]]) })
    const row = within(screen.getByText('Second pass').closest('li')!)
    const pass = row.getByText(/Pass 2/)
    const runs = row.getByText(/3 runs in review history/)
    expect(pass.closest('.sr-only')).not.toBeNull()
    expect(runs.closest('.sr-only')).not.toBeNull()
    expect(document.querySelector('footer')).toBeNull()
    expect(screen.getByRole('status').className).toContain('sr-only')
    expect(screen.getByRole('status').textContent).toBe('1 review shown')
  })

  it('tells running, failed and finished rows apart by label and tone', () => {
    mount()
    expect(screen.getByText('Verifying')).toBeTruthy()
    expect(tone('Verifying')).toContain('text-primary')
    expect(tone('Failed')).toContain('text-destructive')
    expect(tone('No findings')).toContain('text-success')
  })

  it('shows placeholders while loading instead of the empty state', () => {
    mount({ loading: true, reviews: [], empty: <p>Nothing yet</p> })
    expect(screen.queryByText('Nothing yet')).toBeNull()
    expect(screen.queryByRole('list', { name: 'Reviews' })).toBeNull()
  })

  it('shows a completed run with a recorded error as needing a publication check', () => {
    const r = makeReview({ phase: 'completed', error: 'GitHub rejected the review' })
    expect(rowStatus(r)).toBe('Check publication')
  })

  describe('completed series', () => {
    const empty = {
      summary: '',
      walkthrough: [],
      findings: [],
      rejected: [],
      skipped: [],
      complete: true,
      usage: { inputTokens: 1, outputTokens: 1, toolCalls: 0 },
    }
    const finalPass = (priorFindings: number) =>
      makeReview({
        id: 'final',
        phase: 'completed',
        pr: { ...makeReview().pr, number: 40, title: 'Series final pass' },
        result: empty,
        series: series(priorFindings),
      })

    it('counts earlier findings instead of reporting no new findings', () => {
      const r = finalPass(3)
      expect(findingTotal(r)).toBe(3)
      expect(rowStatus(r)).toBe('3 findings')
      expect(needsAttention(r)).toBe(true)
      expect(filterReviews([r], '', 'attention')).toHaveLength(1)
    })

    it('adds this pass’s findings to the earlier ones', () => {
      const finding = {
        path: 'a.ts',
        line: 1,
        title: 'T',
        severity: 'major' as const,
        explanation: '',
        failureScenario: '',
        evidence: [],
      }
      const r = { ...finalPass(1), result: { ...empty, findings: [finding] } }
      expect(rowStatus(r)).toBe('2 findings')
    })

    it('shows the row as needing attention, not clean, with the split explained', () => {
      mount({ reviews: [finalPass(1)] })
      const row = within(screen.getByText('Series final pass').closest('li')!)
      expect(row.getByText('1 finding')).toBeTruthy()
      expect(row.queryByText('No new findings')).toBeNull()
      expect(row.queryByText('No findings')).toBeNull()
      expect(row.getByText('0 in this pass · 1 from earlier passes')).toBeTruthy()
      expect(screen.getByText('Done').nextElementSibling?.textContent).toBe('1')
      const status = row.getByText('1 finding').closest('span[title]')
      expect(status?.className).toContain('text-warning')
      expect(status?.className).not.toContain('text-success')
    })

    it('stays clean when no pass reported anything, and ignores a stale count on other phases', () => {
      expect(rowStatus(finalPass(0))).toBe('No findings')
      expect(needsAttention(finalPass(0))).toBe(false)
      const live = makeReview({ phase: 'verifying', series: series(5) })
      expect(needsAttention(live)).toBe(false)
    })
  })

  it('summarises incomplete runs by what was skipped', () => {
    const r = makeReview({
      phase: 'incomplete',
      result: {
        summary: '',
        walkthrough: [],
        findings: [],
        rejected: [],
        skipped: [{ path: 'a', reason: 'big' }],
        complete: false,
        usage: { inputTokens: null, outputTokens: null, toolCalls: 0 },
      },
    })
    expect(rowStatus(r)).toBe('Incomplete · 1 skipped')
  })
})
