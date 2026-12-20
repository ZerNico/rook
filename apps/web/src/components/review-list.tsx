import { earlierConcern, verificationPending } from '@rook/core'
import { Fragment, useEffect, useMemo, useRef } from 'react'
import type { ReactNode, Ref } from 'react'
import type { Review } from '@rook/core'
import { ListFilterIcon, PauseIcon, SearchIcon, XIcon } from 'lucide-react'
import { Select, SelectTrigger, SelectContent, SelectItem } from './ui/select'
import { Portrait } from './review-desk'
import { OutcomeGlyph, Warn } from './status'
import { Kbd } from './ui/kbd'
import { Skeleton } from './ui/skeleton'
import { formatDuration, fullTime, plural, relativeTime } from '../lib/format'
import {
  activityNotice,
  isActive,
  latestActivity,
  NOTICE_LABEL,
  countLabel,
  countShort,
  progressCount,
  PHASE_LABEL,
  reviewElapsedMs,
} from '../lib/review'
import { cn } from '../lib/utils'

export type ShellFilter = 'active' | 'attention'
export type ReviewFilter = 'all' | ShellFilter

/** A finished analysis whose GitHub write failed or is unconfirmed: check before trusting it. */
export function hasPublicationError(r: Pick<Review, 'phase' | 'error'>): boolean {
  return r.phase === 'completed' && Boolean(r.error)
}

/**
 * Findings the review's series reports: this pass's own plus whatever earlier passes found. A
 * final pass with nothing new is still not clean when an earlier pass reported something.
 */
export function findingTotal(r: Pick<Review, 'result' | 'series'>): number {
  return (r.result?.findings.length ?? 0) + (r.series?.priorFindings ?? 0)
}

const hasEarlierConcerns = (r: Pick<Review, 'result'>) =>
  r.result?.followUp?.findings.some(earlierConcern) === true

/** Include actionable review feedback as well as operational failures. */
export function needsAttention(r: Pick<Review, 'phase' | 'error' | 'result' | 'series'>): boolean {
  return (
    r.phase === 'failed' ||
    r.phase === 'incomplete' ||
    hasPublicationError(r) ||
    (r.phase === 'completed' && (findingTotal(r) > 0 || hasEarlierConcerns(r)))
  )
}

export function matchesFilter(r: Review, filter: ReviewFilter): boolean {
  if (filter === 'active') {
    return isActive(r.phase)
  }
  if (filter === 'attention') {
    return needsAttention(r)
  }
  return true
}

export function matchesQuery(r: Review, q: string): boolean {
  const needle = q.trim().toLowerCase()
  if (!needle) {
    return true
  }
  return [
    r.pr.title,
    r.repo,
    `#${r.pr.number}`,
    String(r.pr.number),
    r.pr.author,
    r.pr.head,
    r.model,
  ]
    .join(' ')
    .toLowerCase()
    .includes(needle)
}

export function filterReviews(
  reviews: Array<Review>,
  q: string,
  filter: ReviewFilter,
): Array<Review> {
  return reviews
    .filter((r) => matchesFilter(r, filter) && matchesQuery(r, q))
    .sort((a, b) => groupRank(a) - groupRank(b))
}

const GROUPS = ['Reviewing', 'Done'] as const
const groupRank = (r: Review) => (isActive(r.phase) ? 0 : 1)

/** One honest line about the run: the latest real activity, or the stored outcome. */
export function rowStatus(r: Review): string {
  if (isActive(r.phase)) {
    const a = latestActivity(r)
    return a?.message ?? PHASE_LABEL[r.phase]
  }
  switch (r.phase) {
    case 'completed': {
      if (r.error) {
        return 'Check publication'
      }
      const n = r.result?.findings.length
      if (n === undefined) {
        return r.preview ? 'Review complete' : 'Published'
      }
      const total = findingTotal(r)
      if (total === 0 && hasEarlierConcerns(r)) {
        return r.result?.followUp?.findings.some((f) => f.status === 'still-present')
          ? 'Earlier finding still present'
          : 'Recheck earlier finding'
      }
      return total === 0 ? 'No findings' : `${total} ${total === 1 ? 'finding' : 'findings'}`
    }
    case 'incomplete': {
      if (r.series?.nextId) {
        return 'Continued'
      }
      if (verificationPending(r.result)) {
        return 'Verification pending'
      }
      if (r.series) {
        return 'Incomplete'
      }
      const s = r.result?.skipped.length
      return s ? `Incomplete · ${s} skipped` : 'Incomplete'
    }
    case 'failed':
      return r.error ?? 'Failed'
    default:
      return PHASE_LABEL[r.phase]
  }
}

const SEVERITIES = ['critical', 'major', 'minor'] as const

/** "1 critical · 2 minor": the stored severity mix, or an empty string without findings. */
export function severitySummary(r: Pick<Review, 'result'>): string {
  const findings = r.result?.findings ?? []
  return SEVERITIES.flatMap((s) => {
    const n = findings.filter((f) => f.severity === s).length
    return n > 0 ? [`${n} ${s}`] : []
  }).join(' · ')
}

export interface ReviewListProps {
  reviews: Array<Review>
  selectedId?: string
  /**
   * The open review is an older run of the selected row. The row then shows a lighter highlight,
   * since it stands for, and opens, the pull request's newest run instead.
   */
  olderRunOpen?: boolean
  now: number
  /** How many runs stand behind a row, by review id. Said to assistive technology only; the review history lists them. */
  runs?: ReadonlyMap<string, number>
  renderAuthor?: (review: Review) => ReactNode
  query: string
  onQueryChange: (q: string) => void
  filter: ReviewFilter
  onFilterChange: (f: ReviewFilter) => void
  /** Wraps a row's content in the right interactive element (router link or button). */
  renderItem: (
    review: Review,
    content: ReactNode,
    state: { selected: boolean; holdsOpenRun: boolean; className: string },
  ) => ReactNode
  searchRef?: Ref<HTMLInputElement>
  loading?: boolean
  empty?: ReactNode
  className?: string
}

const FILTERS: Array<{ value: ReviewFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'attention', label: 'Needs attention' },
]

/** The first interactive element of a row (router link or button). */
const ROW_TARGET = 'a[href], button'

export function ReviewList(props: ReviewListProps) {
  const { reviews, selectedId, now, query, filter } = props
  const scroller = useRef<HTMLDivElement>(null)
  const shown = useMemo(() => filterReviews(reviews, query, filter), [reviews, query, filter])
  const counts = useMemo(
    () => ({
      all: reviews.length,
      active: reviews.filter((r) => isActive(r.phase)).length,
      attention: reviews.filter(needsAttention).length,
    }),
    [reviews],
  )

  // A new search or filter is a new list: start at its top instead of mid-scroll.
  useEffect(() => {
    if (scroller.current) {
      scroller.current.scrollTop = 0
    }
  }, [query, filter])

  // Keep the current review visible when it changes elsewhere (J/K, deep link).
  useEffect(() => {
    if (!selectedId) {
      return
    }
    const rows = scroller.current?.querySelectorAll<HTMLElement>('[data-review-id]') ?? []
    for (const row of rows) {
      if (row.dataset.reviewId === selectedId) {
        row.scrollIntoView({ block: 'nearest' })
        return
      }
    }
  }, [selectedId])

  const choices = FILTERS.map(({ value, label }) => ({ value, label: `${label} ${counts[value]}` }))
  return (
    <div className={cn('@container flex min-h-0 flex-1 flex-col', props.className)}>
      <div className="flex shrink-0 items-center gap-2.5 border-b border-border p-3 @[370px]:px-4 @[370px]:py-3.5">
        <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg border border-border bg-well px-2.5 text-muted-foreground focus-within:ring-2 focus-within:ring-ring/60">
          <SearchIcon aria-hidden className="size-4 shrink-0" />
          <input
            ref={props.searchRef}
            type="search"
            value={query}
            aria-label="Search reviews"
            placeholder="Search reviews"
            autoComplete="off"
            onChange={(e) => props.onQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                props.onQueryChange('')
                if (!query) {
                  e.currentTarget.blur()
                }
              }
              if (e.key === 'ArrowDown' || e.key === 'Enter') {
                e.preventDefault()
                const first = scroller.current?.querySelector<HTMLElement>(ROW_TARGET)
                if (e.key === 'Enter') {
                  first?.click()
                } else {
                  first?.focus()
                }
              }
            }}
            className="h-full min-w-0 flex-1 bg-transparent text-[0.88rem] text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => props.onQueryChange('')}
              className="rounded-sm p-1 hover:bg-accent"
            >
              <XIcon className="size-3.5" />
            </button>
          ) : (
            <Kbd aria-hidden className="hidden sm:inline-flex">
              /
            </Kbd>
          )}
        </label>
        <Select
          items={choices}
          value={filter}
          onValueChange={(v) => {
            if (v === 'all' || v === 'attention' || v === 'active') {
              props.onFilterChange(v)
            }
          }}
        >
          <SelectTrigger
            aria-label={`Filter reviews: ${choices.find((o) => o.value === filter)?.label}`}
            className={cn(
              'gap-2 border-border bg-transparent px-3 text-[0.87rem] text-muted-foreground hover:bg-accent data-[size=default]:h-9 [&>svg:last-child]:hidden',
              filter !== 'all' && 'border-primary/40 bg-accent-soft text-primary',
            )}
          >
            <ListFilterIcon aria-hidden />
            {filter === 'all' ? 'Filter' : filter === 'attention' ? 'Attention' : 'Active'}
          </SelectTrigger>
          <SelectContent className="w-52 p-1">
            {choices.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {props.loading ? (
          <div className="space-y-4 p-4" aria-label="Loading reviews">
            {[1, 2, 3, 4].map((n) => (
              <Skeleton key={n} className="h-14 w-full" />
            ))}
          </div>
        ) : !shown.length ? (
          <div className="px-4 py-12 text-center text-sm text-muted-foreground">
            {!reviews.length ? props.empty : 'No reviews match.'}
          </div>
        ) : (
          <ul aria-label="Reviews" className="m-0 list-none p-0">
            {GROUPS.map((label, rank) => {
              const group = shown.filter((r) => groupRank(r) === rank)
              if (!group.length) {
                return null
              }
              return (
                <Fragment key={label}>
                  <li
                    role="presentation"
                    className="flex items-center gap-2 border-b border-hair bg-well px-4 py-2 text-[0.8rem] font-medium text-muted-foreground"
                  >
                    <span>{label}</span>
                    <span className="text-[0.75rem] tnum opacity-90">{group.length}</span>
                  </li>
                  {group.map((r) => (
                    <Row
                      key={r.id}
                      review={r}
                      selected={r.id === selectedId && !props.olderRunOpen}
                      holdsOpenRun={r.id === selectedId && props.olderRunOpen === true}
                      runs={props.runs?.get(r.id) ?? 1}
                      now={now}
                      renderAuthor={props.renderAuthor}
                      renderItem={props.renderItem}
                    />
                  ))}
                </Fragment>
              )
            })}
          </ul>
        )}
      </div>
      {/* The count is for assistive technology only; a visible footer was permanent clutter. */}
      <p role="status" className="sr-only">
        {plural(shown.length, 'review')} shown
      </p>
    </div>
  )
}

function Row({
  review: r,
  selected,
  holdsOpenRun,
  runs,
  now,
  renderAuthor,
  renderItem,
}: {
  review: Review
  selected: boolean
  holdsOpenRun: boolean
  runs: number
  now: number
  renderAuthor?: ReviewListProps['renderAuthor']
  renderItem: ReviewListProps['renderItem']
}) {
  const active = isActive(r.phase)
  const count = progressCount(r)
  const notice = activityNotice(r)
  const publication = hasPublicationError(r)
  const earlier = r.phase === 'completed' ? (r.series?.priorFindings ?? 0) : 0
  const own = severitySummary(r)
  // Severity only describes this pass, so say so when earlier passes add to the count.
  const mix =
    earlier > 0
      ? `${own ? `${r.result?.findings.length} in this pass (${own})` : '0 in this pass'} · ${earlier} from earlier passes`
      : own
  const detail = publication && r.error ? r.error : mix
  const status = rowStatus(r)
  // Only a failure gets color; everything else is plain text, quieter when nothing needs a look.
  const withFindings = (r.result?.findings.length ?? 0) + earlier > 0 || hasEarlierConcerns(r)
  const tone =
    r.phase === 'failed'
      ? 'text-destructive'
      : active
        ? 'text-primary'
        : publication || withFindings
          ? 'text-warning'
          : r.phase === 'completed'
            ? 'text-success'
            : 'text-muted-foreground'
  const content = (
    <>
      {renderAuthor?.(r) ?? <Portrait name={r.pr.author} className="size-7 @[340px]:size-[31px]" />}
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-center justify-between gap-2.5">
          <span
            className="truncate text-[0.92rem] font-semibold tracking-[-0.015em] text-foreground"
            title={r.pr.title}
          >
            {r.pr.title}
          </span>
          <time
            className="shrink-0 text-[0.79rem] text-muted-foreground tnum"
            title={fullTime(r.updatedAt)}
            dateTime={r.updatedAt}
          >
            {relativeTime(r.updatedAt, now)}
          </time>
        </span>
        {/* The repository and number come first and keep their room. A status that does not fit
            beside them wraps to its own line instead of squeezing them. */}
        <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[0.81rem] text-muted-foreground">
          <span className="flex max-w-full min-w-0 items-baseline gap-1.5">
            <span className="truncate">{r.repo}</span>
            <span className="shrink-0 font-medium text-foreground/80 tnum">#{r.pr.number}</span>
          </span>
          <span
            className={cn(
              'flex max-w-full min-w-0 items-center gap-1 text-[0.78rem] font-medium [&_svg]:size-3.5',
              tone,
            )}
            title={detail ? `${status} · ${detail}` : status}
          >
            {publication || withFindings ? (
              <Warn className="shrink-0" />
            ) : (
              <OutcomeGlyph phase={r.phase} className="shrink-0" />
            )}
            <span className="truncate">
              {active ? PHASE_LABEL[r.phase] : r.phase === 'failed' ? 'Failed' : status}
            </span>
            {count && (
              <span className="shrink-0 tnum" title={countLabel(count)}>
                {countShort(count)}
              </span>
            )}
          </span>
          {r.paused && (
            <span
              className="inline-flex shrink-0 items-center gap-1 text-[0.78rem] [&_svg]:size-3.5"
              title="Automatic reviews are paused on this pull request"
            >
              <PauseIcon aria-hidden className="shrink-0" />
              Paused
            </span>
          )}
        </span>
        <span className="sr-only">
          <span>{r.pr.author}</span> · <span>{formatDuration(reviewElapsedMs(r, now))}</span>
          {!renderAuthor && r.pr.draft && ' · Draft'}
          {r.series && <span> · Pass {r.series.pass}</span>}
          {runs > 1 && <span> · {plural(runs, 'run')} in review history</span>}
          {detail && <span>{detail}</span>}
          {(active || r.phase === 'failed') && (
            <span title={status}>
              {r.phase === 'failed' && <span>Failed: </span>}
              {status}
            </span>
          )}
          {notice && NOTICE_LABEL[notice]}
          {holdsOpenRun && <span> · Another run of this pull request is open</span>}
        </span>
      </span>
    </>
  )
  return (
    <li data-review-id={r.id} className="border-b border-hair">
      {renderItem(r, content, {
        selected,
        holdsOpenRun,
        className: cn(
          'relative flex w-full min-w-0 items-center gap-3 px-3 py-4 text-left outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset @[370px]:px-[19px] @[370px]:py-[18px]',
          selected &&
            'bg-accent-soft before:absolute before:inset-y-3 before:left-0 before:w-[3px] before:rounded-r before:bg-primary hover:bg-accent-soft',
          // Lighter than selected: the row holds the open run but opens a newer one.
          holdsOpenRun &&
            'bg-accent-soft/45 before:absolute before:inset-y-3 before:left-0 before:w-[3px] before:rounded-r before:bg-primary/35',
        ),
      })}
    </li>
  )
}
