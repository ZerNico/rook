import { useMemo } from 'react'
import { readBadge, saveBadge } from './pull-badges'
import type { Review } from '@rook/core'
import { useQuery } from '@tanstack/react-query'
import { rook } from './api'
import { statusQuery } from './queries'

// A PR can have many reviews, but only one current state. Share the query
// between its visible row, the detail and historical review links.
export function usePullStatus(review: Review | undefined, visible = true) {
  const session = useQuery({ ...statusQuery, enabled: false })
  const enabled = Boolean(visible && review && (session.data?.host || session.data?.github))
  const appId = session.data?.host?.account ?? session.data?.github?.appId
  const key = appId && review ? `${appId}:${review.id}` : undefined
  const previous = useMemo(() => (key ? readBadge(key) : undefined), [key])
  const query = useQuery({
    queryKey: ['pull-status', appId, review?.repositoryId ?? review?.repo, review?.pr.number],
    enabled,
    queryFn: ({ signal }) => {
      if (!review) {
        throw new Error('Review unavailable')
      }
      return rook((c) => c.rook.pullStatus({ params: { id: review.id } }), signal).then((live) => {
        if (key && !signal.aborted) {
          saveBadge(key, live)
        }
        return live
      })
    },
    retry: false,
    staleTime: 60_000,
    refetchInterval: (q) => (q.state.data?.state === 'merged' ? false : 120_000),
  })
  return {
    live: query.isError ? undefined : query.data,
    badge: query.isError ? undefined : (query.data ?? (query.isFetching ? previous : undefined)),
    authorId: query.data?.authorId ?? review?.pr.authorId ?? previous?.authorId,
  }
}
