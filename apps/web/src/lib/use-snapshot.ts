import { useQuery } from '@tanstack/react-query'
import { useFallbackPolling } from './events'
import { snapshotQuery } from './queries'

/**
 * The authoritative snapshot. While the live stream is down it polls slowly so the UI keeps
 * converging; when the stream is healthy, events trigger refetches instead.
 */
export function useSnapshot() {
  const poll = useFallbackPolling()
  return useQuery({ ...snapshotQuery, refetchInterval: poll ? 5000 : false })
}
