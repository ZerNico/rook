import { useEffect, useState, useMemo, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { ListChecksIcon } from 'lucide-react'
import type { Review } from '@rook/core'
import { ReviewList, filterReviews } from './review-list'
import type { ReviewFilter } from './review-list'
import { usePullStatus } from '../lib/use-pull-status'
import { Portrait } from './review-desk'
import { PullState } from './pull-state'
import { Button } from './ui/button'
import { useNow } from '../lib/clock'
import { useHotkey } from '../lib/hotkeys'
import { reviewQuery } from '../lib/queries'
import { buildInbox, pullRequestKey } from '../lib/series'
import { useSnapshot } from '../lib/use-snapshot'
import { isActive } from '../lib/review'

const NO_REVIEWS: Array<Review> = []

// The list remains navigable in focus mode and on phones, even when only
// the detail panel is mounted. Register exactly one set of inbox shortcuts.
export function useInboxNavigation(previewFirst: boolean) {
  const { data, isPending, isError } = useSnapshot()
  const { q, f, focus } = useSearch({ strict: false })
  const navigate = useNavigate()
  const explicit = useParams({
    strict: false,
    select: (p) => (typeof p.id === 'string' ? p.id : undefined),
  })
  const searchRef = useRef<HTMLInputElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  // One row per pull request. Opening any of its runs highlights that row; it never adds one.
  const inbox = useMemo(() => buildInbox(data?.reviews ?? NO_REVIEWS), [data?.reviews])
  const reviews = inbox.rows
  const runs = useMemo(
    () => new Map([...inbox.groups].map(([id, group]) => [id, group.records.length])),
    [inbox],
  )
  const filter: ReviewFilter = f ?? 'all'
  const shown = useMemo(() => filterReviews(reviews, q ?? '', filter), [reviews, q, filter])

  // A run opened by link may have fallen out of the snapshot while a newer run of its pull
  // request is still in it. Read that run (the detail asks for the same query) to find the row.
  const outside = explicit !== undefined && !inbox.rowIdOf.has(explicit)
  const opened = useQuery({ ...reviewQuery(explicit ?? ''), enabled: outside, retry: false })
  const selectedId =
    explicit === undefined
      ? previewFirst
        ? shown[0]?.id
        : undefined
      : (inbox.rowIdOf.get(explicit) ??
        (opened.data ? inbox.rowIdOfPullRequest.get(pullRequestKey(opened.data)) : undefined) ??
        explicit)

  useHotkey('/', (e) => {
    e.preventDefault()
    const focusSearch = () => {
      searchRef.current?.focus()
      searchRef.current?.select()
    }
    if (searchRef.current) {
      focusSearch()
    } else {
      void navigate({ to: '/reviews', search: { q, f }, replace: true }).then(focusSearch)
    }
  })

  const focusRow = (dir: 1 | -1) => {
    const rows = Array.from(
      rootRef.current?.querySelectorAll<HTMLElement>('[data-review-id]') ?? [],
    )
    if (!rows.length) {
      return
    }
    const current = rows.findIndex((row) => row.contains(document.activeElement))
    const next = rows[adjacentIndex(current, rows.length, dir)]
    next?.querySelector<HTMLElement>('a[href], button')?.focus()
  }

  const step = (dir: 1 | -1) => {
    if (!shown.length) {
      return
    }
    if (selectedId === undefined) {
      focusRow(dir)
      return
    }
    const i = shown.findIndex((r) => r.id === selectedId)
    const next = shown[adjacentIndex(i, shown.length, dir)]
    if (next && next.id !== selectedId) {
      void navigate({
        to: '/reviews/$id',
        params: { id: next.id },
        search: { q, f, focus },
        replace: true,
      })
    }
  }
  useHotkey('j', () => step(1))
  useHotkey('k', () => step(-1))
  const arrow = (e: KeyboardEvent, direction: 1 | -1) => {
    const root = rootRef.current
    if (!root || (e.target !== document.body && !root.contains(document.activeElement))) {
      return
    }
    e.preventDefault()
    step(direction)
  }
  useHotkey('ArrowDown', (e) => arrow(e, 1))
  useHotkey('ArrowUp', (e) => arrow(e, -1))
  return {
    explicit,
    focused: Boolean(explicit) && focus === 1,
    onboarding: !explicit && (data ? reviews.length === 0 : isError),
    pane: {
      reviews,
      runs,
      selectedId,
      // The row stands for the newest run; opening an older one gives it a lighter highlight.
      olderRunOpen: explicit !== undefined && selectedId !== undefined && selectedId !== explicit,
      query: q ?? '',
      filter,
      isPending,
      rootRef,
      searchRef,
    },
  }
}

// A deep link may not match the current filter. Enter from the appropriate end
// instead of skipping the first visible item or getting stuck on that link.
function adjacentIndex(current: number, count: number, dir: 1 | -1) {
  if (current < 0) {
    return dir === 1 ? 0 : count - 1
  }
  return current + dir
}

export function ReviewListPane({
  reviews,
  runs,
  selectedId,
  olderRunOpen,
  query,
  filter,
  isPending,
  rootRef,
  searchRef,
}: ReturnType<typeof useInboxNavigation>['pane']) {
  const navigate = useNavigate()
  const now = useNow(reviews.some((r) => isActive(r.phase)))
  const setSearch = (patch: { q?: string; f?: ReviewFilter }) =>
    void navigate({
      to: '/reviews',
      search: (prev) => {
        const nextQ = patch.q !== undefined ? patch.q : prev.q
        const nextF = patch.f !== undefined ? patch.f : (prev.f ?? 'all')
        return { q: nextQ || undefined, f: nextF === 'all' ? undefined : nextF }
      },
      replace: true,
    })

  return (
    <div ref={rootRef} className="flex min-h-0 flex-1 flex-col">
      <ReviewList
        reviews={reviews}
        runs={runs}
        renderAuthor={(review) => <InboxAuthor review={review} />}
        selectedId={selectedId}
        olderRunOpen={olderRunOpen}
        now={now}
        query={query}
        onQueryChange={(value) => setSearch({ q: value })}
        filter={filter}
        onFilterChange={(f) => setSearch({ f })}
        searchRef={searchRef}
        loading={isPending}
        empty={
          <div className="flex flex-col items-center gap-3">
            <ListChecksIcon aria-hidden className="size-5" />
            <p>No reviews yet.</p>
            <Button size="sm" variant="outline" render={<Link to="/new" search={{}} />}>
              Review a pull request
            </Button>
          </div>
        }
        renderItem={(review, content, state) => (
          <Link
            to="/reviews/$id"
            params={{ id: review.id }}
            search={(p) => ({ q: p.q, f: p.f })}
            className={state.className}
            aria-current={state.selected ? 'page' : state.holdsOpenRun ? 'true' : undefined}
          >
            {content}
          </Link>
        )}
      />
    </div>
  )
}

/** Do not make a GitHub request for every offscreen PR in the inbox. */
function InboxAuthor({ review }: { review: Review }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const node = ref.current
    if (!node || typeof IntersectionObserver === 'undefined') {
      return
    }
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  const { badge: live, authorId } = usePullStatus(review, visible)
  const state = live?.state ?? (review.pr.draft ? 'draft' : undefined)
  return (
    <span ref={ref} className="relative inline-flex shrink-0">
      <Portrait
        name={review.pr.author}
        authorId={authorId}
        lazy={!visible}
        className="size-7 @[340px]:size-[31px]"
      />
      <PullState
        compact
        state={state}
        mergeable={live?.mergeable}
        className="absolute -right-1 -bottom-1 rounded-full bg-card p-[2px] motion-safe:transition-colors"
      />
    </span>
  )
}
