import { useSearch } from '@tanstack/react-router'
import { EmptyInbox } from './getting-started'
import { ErrorPanel } from './route-states'
import { RookMark } from './brand'
import { ReviewDetail } from './review-detail'
import { filterReviews } from './review-list'
import { inboxReviews } from '../lib/series'
import { useSnapshot } from '../lib/use-snapshot'

export function ReviewHome({ picking = false }: { picking?: boolean }) {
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
    return <EmptyInbox snapshot={snapshot.data} picking={picking} />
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
