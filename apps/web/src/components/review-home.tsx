import { Link, useSearch } from '@tanstack/react-router'
import { ArrowUpRightIcon } from 'lucide-react'
import { GettingStarted } from './getting-started'
import { ErrorPanel } from './route-states'
import { RookMark } from './brand'
import { ReviewDetail } from './review-detail'
import { filterReviews } from './review-list'
import { inboxReviews } from '../lib/series'
import { useSnapshot } from '../lib/use-snapshot'

export function ReviewHome() {
  const snapshot = useSnapshot()
  const { q, f } = useSearch({ from: '/_app' })
  const hasReviews = (snapshot.data?.reviews.length ?? 0) > 0

  if (snapshot.isError && !snapshot.data) {
    return (
      <div className="h-full overflow-y-auto">
        <div className="mx-auto max-w-2xl px-5 py-5 sm:px-10 sm:py-10">
          <RookMark className="mb-5 size-12 text-foreground" />
          <ErrorPanel error={snapshot.error} onRetry={() => void snapshot.refetch()} />
        </div>
      </div>
    )
  }

  if (snapshot.data && !hasReviews) {
    return (
      <div className="h-full overflow-y-auto">
        <div className="mx-auto max-w-2xl px-5 py-5 sm:px-10 sm:py-10">
          <h1 className="text-2xl font-semibold tracking-tight">Set up your first review</h1>
          <p className="mt-3 mb-6 text-[0.95rem] leading-snug text-muted-foreground">
            Reviews you start here are private. Nothing is posted to GitHub.
          </p>
          <GettingStarted />
          <p className="mt-6 text-sm text-muted-foreground">
            <Link
              to="/demo"
              search={{ run: 'regression' }}
              className="inline-flex items-center gap-1 font-medium text-primary underline-offset-4 hover:underline"
            >
              Watch a sample review <ArrowUpRightIcon aria-hidden className="size-3.5" />
            </Link>
          </p>
        </div>
      </div>
    )
  }

  const selected = filterReviews(inboxReviews(snapshot.data?.reviews ?? []), q ?? '', f ?? 'all')[0]
  if (!selected) {
    return (
      <div className="m-auto p-8 text-center text-sm text-muted-foreground">
        {snapshot.isPending ? 'Loading reviews…' : 'Choose a different search or filter.'}
      </div>
    )
  }
  return <ReviewDetail key={selected.id} id={selected.id} search={{ q, f }} />
}
