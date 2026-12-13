import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { Review, Snapshot } from '@rook/core'
import { useFallbackPolling } from './events'
import { keys, publicationQuery, reviewQuery } from './queries'
import { errorMessage, rook } from './api'
import { assembleSeries } from './series-review'
import { isActive } from './review'

/** Review detail with an instant header from the list cache and a polling fallback. */
export function useReview(id: string) {
  const qc = useQueryClient()
  const poll = useFallbackPolling()
  return useQuery({
    ...reviewQuery(id),
    placeholderData: () =>
      qc.getQueryData<Snapshot>(keys.snapshot)?.reviews.find((r) => r.id === id),
    refetchInterval: (query) => {
      const phase = query.state.data?.phase
      return poll && phase && isActive(phase) ? 3000 : false
    },
  })
}

export function usePublication(id: string, hasResult: boolean) {
  return useQuery(publicationQuery(id, hasResult))
}

/** Reuse snapshot metadata and cache one merged
 * view, not a second copy of every overlapping patch in a long series. */
export function useSeriesReview(review: Review | undefined, placeholder: boolean) {
  const combined =
    review?.series?.previousId &&
    (review.phase === 'completed' || review.phase === 'incomplete' || isActive(review.phase))
  // Avoid refetching old patches on each SSE activity. Refresh once when the
  // patch arrives and once when a final result replaces the active pass.
  const stage =
    review && isActive(review.phase) ? (review.diff ? 'captured' : 'preparing') : review?.phase
  const series = useQuery({
    queryKey: [...keys.series(review?.id ?? ''), stage],
    enabled: Boolean(combined) && !placeholder,
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
    queryFn: ({ client, signal }) => {
      if (!review) {
        throw new Error('Review unavailable')
      }
      const history = client.getQueryData<Snapshot>(keys.snapshot)?.reviews ?? []
      const cached = new Map(history.map((r) => [r.id, r]))
      return assembleSeries(
        review,
        (id) => client.getQueryData<Review>(keys.review(id)) ?? cached.get(id),
        (id) => rook((c) => c.rook.review({ params: { id } }), signal),
      )
    },
  })
  return combined
    ? {
        data: series.data,
        loading: series.isPending || series.isRefetching,
        error: series.isError ? errorMessage(series.error) : undefined,
        retry: () => void series.refetch(),
      }
    : undefined
}
