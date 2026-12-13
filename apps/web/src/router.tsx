import { createRouter } from '@tanstack/react-router'
import type { RouterHistory } from '@tanstack/react-router'
import type { QueryClient } from '@tanstack/react-query'
import type { Status } from '@rook/core'
import { setUnauthorizedHandler } from './lib/api'
import { keys } from './lib/queries'
import { routeTree } from './routeTree.gen'
import { RouteError, NotFound } from './components/route-states'

export function createAppRouter(queryClient: QueryClient, history?: RouterHistory) {
  // Register before the protected route loader can prefetch. The shell reacts to
  // the status change, just as it does for logout or a session status refresh.
  setUnauthorizedHandler(() => {
    const current = queryClient.getQueryData<Status>(keys.status)
    if (current?.auth === 'authenticated') {
      void queryClient.cancelQueries({ queryKey: keys.status })
      queryClient.setQueryData<Status>(keys.status, { auth: 'anonymous', mode: current.mode })
    }
  })
  return createRouter({
    routeTree,
    history,
    context: { queryClient },
    defaultPreload: 'intent',
    defaultPreloadStaleTime: 0,
    // The inbox and review panels own their scroll positions. Restoring by DOM path
    // replays a previous tab's offset into whichever panel occupies its slot now.
    scrollRestoration: ({ location }) =>
      location.pathname !== '/reviews' && !location.pathname.startsWith('/reviews/'),
    defaultErrorComponent: RouteError,
    defaultNotFoundComponent: NotFound,
  })
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>
  }
}
