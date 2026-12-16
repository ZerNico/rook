import { connectedHost } from '../lib/code-host'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { ArrowLeftIcon, ArrowRightIcon } from 'lucide-react'
import { DETAIL_PAD, ReviewWorkspace, defaultTab } from './review-workspace'
import type { ReviewSearch } from '../lib/search'
import type { WorkspaceTab } from './review-workspace'
import { EmptyPanel, ErrorPanel } from './route-states'
import { Button } from './ui/button'
import { Skeleton } from './ui/skeleton'
import { ApiError, errorMessage } from '../lib/api'
import { useNow } from '../lib/clock'
import { useMediaQuery } from '../lib/media'
import { useHotkey } from '../lib/hotkeys'
import { statusQuery, usePublishReview, useReviewAction } from '../lib/queries'
import { isActive } from '../lib/review'
import { DESK_QUERY } from './review-desk'
import { ReviewHistory } from './review-history'
import { newerRun, reviewHistory } from '../lib/series'
import { NewerReviewNotice } from './newer-review-notice'
import { usePullStatus } from '../lib/use-pull-status'
import { useSnapshot } from '../lib/use-snapshot'
import { usePublication, useReview, useSeriesReview } from '../lib/use-review'

export function ReviewDetail({ id, search }: { id: string; search: ReviewSearch }) {
  const navigate = useNavigate()
  const desktop = useMediaQuery(DESK_QUERY)
  const focused = search.focus === 1
  const solo = focused || !desktop
  const toggleFocus = () =>
    void navigate({
      to: '/reviews/$id',
      params: { id },
      search: { ...search, focus: focused ? undefined : 1 },
      replace: true,
    })
  useHotkey('z', toggleFocus)
  useHotkey('Escape', toggleFocus, focused)
  const wide = useMediaQuery('(min-width: 1280px)')
  const inboxSearch = { q: search.q, f: search.f, archive: search.archive, term: search.term }
  const query = useReview(id)
  const review = query.data
  const { live: pullStatus, badge, authorId } = usePullStatus(review)
  const app = connectedHost(useQuery(statusQuery).data)
  const seriesView = useSeriesReview(review, query.isPlaceholderData)
  const publication = usePublication(
    id,
    search.tab === 'github' && Boolean(review?.result) && !query.isPlaceholderData,
  )
  const cancel = useReviewAction('cancel')
  const retry = useReviewAction('retry')
  const continuation = useReviewAction('continueReview')
  const publish = usePublishReview()
  // One mutation object outlives a route-param change; only its own review may show its state.
  const publishHere = publish.variables?.id === id
  const now = useNow(Boolean(review && isActive(review.phase)))
  const [nonce, setNonce] = useState(0)
  const data = useSnapshot().data
  const snapshot = data?.reviews
  const history = useMemo(
    () => (review ? reviewHistory(review, snapshot) : undefined),
    [review, snapshot],
  )

  // Someone who saw this run in flight is following it. Only they are moved along when it hands
  // over to another run. A back link, history entry or run opened already settled never redirects.
  const settled = review !== undefined && review.id === id && !query.isPlaceholderData
  const [watchedId, setWatchedId] = useState<string>()
  if (settled && isActive(review.phase) && watchedId !== id) {
    setWatchedId(id)
  }
  const watching = watchedId === id
  // A newer run of the same pull request. A finished run stays put and points to it; a run that
  // was superseded while the reader watched it gives way to it.
  const newer = useMemo(() => (review ? newerRun(review, snapshot) : undefined), [review, snapshot])
  const replaced = watching && settled && review.phase === 'superseded' && newer !== undefined
  // Moving to another run keeps the inbox query, the open tab and focus mode. Run-specific
  // anchors (file, line, finding, issue, pass scope) stay behind.
  const { q, f, tab: openTab, archive: archiveId, term, focus: focusMode } = search
  const carried = useMemo(
    () => ({ q, f, tab: openTab, archive: archiveId, term, focus: focusMode }),
    [q, f, openTab, archiveId, term, focusMode],
  )
  const replacedBy = replaced ? newer.id : undefined
  useEffect(() => {
    if (replacedBy) {
      // Replace, so Back does not land on the run that was stopped.
      void navigate({
        to: '/reviews/$id',
        params: { id: replacedBy },
        search: carried,
        replace: true,
      })
    }
  }, [replacedBy, navigate, carried])

  const title = review?.pr.title
  useEffect(() => {
    if (title) {
      document.title = `${title} · Rook`
    }
    return () => {
      document.title = 'Rook'
    }
  }, [title])

  const focus = useMemo(
    () =>
      search.file && search.line ? { path: search.file, line: search.line, nonce } : undefined,
    [search.file, search.line, nonce],
  )

  if (!review) {
    if (query.isError) {
      const missing = query.error instanceof ApiError && query.error.status === 404
      return missing ? (
        <EmptyPanel
          title="Review not found"
          action={
            <Button variant="outline" size="sm" render={<Link to="/reviews" search={{}} />}>
              Back to reviews
            </Button>
          }
        >
          It may have been removed, or the link is wrong.
        </EmptyPanel>
      ) : (
        <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />
      )
    }
    return <DetailSkeleton />
  }

  const tab = search.tab ?? defaultTab(review, wide)
  const setTab = (next: WorkspaceTab) =>
    void navigate({
      to: '/reviews/$id',
      params: { id },
      // A file/line pair belongs to an explicit jump, not the next visit to Diff.
      search: { ...search, tab: next, file: undefined, line: undefined },
      replace: true,
    })

  const actionError = cancel.isError
    ? errorMessage(cancel.error)
    : retry.isError
      ? errorMessage(retry.error)
      : continuation.isError
        ? errorMessage(continuation.error)
        : undefined

  const repo = data?.repositories.find((r) =>
    review.repositoryId ? r.id === review.repositoryId : r.fullName === review.repo,
  )
  const archive = search.archive === repo?.id ? search.archive : undefined
  const scope = search.scope ?? 'whole'
  const chooseScope = (choice: 'whole' | 'pass') =>
    void navigate({
      to: '/reviews/$id',
      params: { id },
      search: {
        ...search,
        scope: choice === 'pass' ? 'pass' : undefined,
        issue: undefined,
        finding: undefined,
        file: undefined,
        line: undefined,
      },
      replace: true,
    })
  const series = review.series
  const followUp = review.result?.followUp
  const seriesNav = series && {
    previous: series.previousId && (
      <PassLink id={series.previousId} search={inboxSearch} direction="previous" />
    ),
    next: series.nextId && <PassLink id={series.nextId} search={inboxSearch} direction="next" />,
  }

  return (
    <ReviewWorkspace
      pullStatus={pullStatus}
      badge={badge}
      authorId={authorId}
      review={review}
      detailLoading={query.isPlaceholderData}
      scope={scope}
      showWhole={() => chooseScope('whole')}
      repositoryLink={
        repo && (
          <Link
            to="/repositories/$repoId/reviews"
            params={{ repoId: repo.id }}
            search={{ term: archive ? search.term : undefined }}
            title={`View reviews for ${review.repo}`}
            aria-label={`View reviews for ${review.repo}`}
            className="min-w-0 truncate hover:text-primary hover:underline"
          >
            <span className="@max-lg/detail:hidden">
              {review.repo.slice(0, review.repo.lastIndexOf('/') + 1)}
            </span>
            <b className="font-semibold text-foreground">{review.repo.split('/').at(-1)}</b>
          </Link>
        )
      }
      issue={search.issue}
      onIssueChange={(issue) =>
        void navigate({
          to: '/reviews/$id',
          params: { id },
          search: { ...search, issue, finding: undefined },
          replace: true,
        })
      }
      publication={{
        appSlug: app?.slug,
        data: publication.data,
        isLoading: publication.isLoading,
        error: publication.isError ? errorMessage(publication.error) : undefined,
        retry: () => void publication.refetch(),
        publish: {
          run: (confirmation) => publish.mutate({ id, confirmation }),
          pending: publishHere && publish.isPending,
          error: publishHere && publish.isError ? errorMessage(publish.error) : undefined,
          reset: () => publish.reset(),
        },
      }}
      now={now}
      tab={tab}
      onTabChange={setTab}
      diffFocus={focus}
      focusKey={search.finding}
      onViewInDiff={(path, line) => {
        setNonce((n) => n + 1)
        void navigate({
          to: '/reviews/$id',
          params: { id },
          search: { ...search, tab: 'diff', file: path, line },
          replace: true,
        })
      }}
      actions={{
        cancel: () => cancel.mutate(id),
        retry: () =>
          retry.mutate(id, {
            onSuccess: (next) => {
              if (next.id !== id) {
                void navigate({ to: '/reviews/$id', params: { id: next.id }, search: {} })
              }
            },
          }),
        continueReview: () =>
          continuation.mutate(id, {
            onSuccess: (next) => {
              void navigate({ to: '/reviews/$id', params: { id: next.id }, search: {} })
            },
          }),
        cancelling: cancel.isPending,
        retrying: retry.isPending,
        continuing: continuation.isPending,
        error: actionError,
      }}
      seriesNav={seriesNav}
      followUpLink={
        followUp && (
          <PassLink
            id={followUp.previousId}
            search={inboxSearch}
            direction="previous"
            label="Open previous review"
          />
        )
      }
      history={
        history && (
          <ReviewHistory
            history={history}
            currentId={id}
            search={inboxSearch}
            now={now}
            scope={scope}
            onScopeChange={seriesView ? chooseScope : undefined}
          />
        )
      }
      seriesView={seriesView}
      focused={focused}
      onToggleFocus={toggleFocus}
      notice={
        <NewerReviewNotice
          newer={replaced ? undefined : newer}
          search={carried}
          className={DETAIL_PAD}
        />
      }
      leading={
        archive ? (
          <Link
            to="/repositories/$repoId/reviews"
            params={{ repoId: archive }}
            search={{ term: search.term }}
            aria-label="Back to repository reviews"
            className="inline-flex size-9 items-center justify-center rounded-md hover:bg-accent"
          >
            <ArrowLeftIcon aria-hidden className="size-4" />
          </Link>
        ) : (
          solo && (
            <Link
              to="/reviews"
              search={inboxSearch}
              aria-label="Back to reviews"
              className="inline-flex h-9 min-w-8 justify-center shrink-0 items-center gap-1.5 rounded-sm text-sm font-medium hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ArrowLeftIcon aria-hidden className="size-4" />
              <span className="hidden sm:inline">Reviews</span>
            </Link>
          )
        )
      }
    />
  )
}

function PassLink({
  id,
  search,
  direction,
  label,
}: {
  id: string
  search: { q?: string; f?: ReviewSearch['f'] }
  direction: 'previous' | 'next'
  label?: string
}) {
  const previous = direction === 'previous'
  const Icon = previous ? ArrowLeftIcon : ArrowRightIcon
  return (
    <Link
      to="/reviews/$id"
      params={{ id }}
      search={search}
      className="inline-flex items-center gap-1.5 rounded-sm font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring"
    >
      {previous && <Icon aria-hidden className="size-3.5" />}
      {label ?? (previous ? 'Previous pass' : 'Next pass')}
      {!previous && <Icon aria-hidden className="size-3.5" />}
    </Link>
  )
}

function DetailSkeleton() {
  return (
    <div className="space-y-4 p-6" aria-busy aria-label="Loading review">
      <Skeleton className="h-3 w-40" />
      <Skeleton className="h-6 w-2/3" />
      <Skeleton className="h-3 w-1/2" />
      <Skeleton className="mt-6 h-40 w-full" />
    </div>
  )
}
