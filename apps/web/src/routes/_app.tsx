import { clearBadges } from '../lib/pull-badges'
import { useEffect, useRef, useState } from 'react'
import {
  createFileRoute,
  Outlet,
  useNavigate,
  useLocation,
  useRouter,
} from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSnapshot } from '../lib/use-snapshot'
import { TopNav } from '../components/shell'
import { CommandPalette, ShortcutsDialog } from '../components/palette'
import { ConnectionBanner } from '../components/connection-banner'
import { openEventStream } from '../lib/events'
import type { StreamHandle } from '../lib/events'
import { requireAuth, safeRedirect } from '../lib/guards'
import { useHotkey } from '../lib/hotkeys'
import { searchString } from '../lib/search'
import { useMediaQuery } from '../lib/media'
import { keys, snapshotQuery, statusQuery } from '../lib/queries'
import { ReviewDesk, DESK_QUERY } from '../components/review-desk'
import { ReviewHome } from '../components/review-home'
import { ReviewListPane, useInboxNavigation } from '../components/review-list-pane'
import type { InboxSearch } from '../lib/search'

export const Route = createFileRoute('/_app')({
  validateSearch: (s: unknown): InboxSearch => {
    const f = searchString(s, 'f')
    return { q: searchString(s, 'q'), f: f === 'active' || f === 'attention' ? f : undefined }
  },
  beforeLoad: ({ context, location }) => requireAuth(context.queryClient, location.href),
  loader: ({ context }) => {
    // Warm the snapshot without blocking navigation; the shell renders its own loading state.
    void context.queryClient.prefetchQuery(snapshotQuery)
  },
  component: SessionGuard,
})

// End the protected subtree (including its stream and active queries) before
// clearing session data. Exactly one navigation owns the return destination.
function SessionGuard() {
  const qc = useQueryClient()
  const { data } = useQuery(statusQuery)
  const router = useRouter()
  useEffect(() => {
    if (!data || data.auth === 'authenticated') {
      return
    }
    clearBadges()
    const { location } = router.state
    qc.removeQueries({ predicate: (q) => q.queryKey[0] !== keys.status[0] })
    if (data.auth === 'setup') {
      void router.navigate({ to: '/setup', replace: true })
    } else {
      // Signing out from Settings should not send the next login back there.
      const redirect = location.pathname === '/settings' ? undefined : safeRedirect(location.href)
      void router.navigate({ to: '/login', search: { redirect }, replace: true })
    }
  }, [data, router, qc])
  return data?.auth === 'authenticated' ? <AppShell /> : null
}

function AppShell() {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const { q, f } = Route.useSearch()
  const fullScreen = useLocation({
    select: (l) => l.pathname.startsWith('/reviews/') && l.search.focus === 1,
  })
  const [palette, setPalette] = useState(false)
  const [shortcuts, setShortcuts] = useState(false)

  // One app-wide event stream, opened from the first consistent cursor and kept across routes.
  const snapshot = useSnapshot()
  const cursor = snapshot.data?.cursor
  const handle = useRef<StreamHandle | undefined>(undefined)
  useEffect(() => {
    if (cursor === undefined || handle.current) {
      return
    }
    handle.current = openEventStream(qc, cursor, () => {
      void qc.invalidateQueries({ queryKey: keys.status })
    })
  }, [cursor, qc])
  useEffect(
    () => () => {
      handle.current?.close()
      handle.current = undefined
    },
    [],
  )

  useHotkey('mod+k', (e) => {
    e.preventDefault()
    setPalette((o) => !o)
  })
  useHotkey('n', (e) => {
    e.preventDefault()
    void navigate({ to: '/new', search: { q, f } })
  })
  useHotkey('?', (e) => {
    e.preventDefault()
    setShortcuts(true)
  })

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background">
      {!fullScreen && (
        <TopNav onOpenPalette={() => setPalette(true)} onShortcuts={() => setShortcuts(true)} />
      )}
      <ConnectionBanner />
      <main id="main" className="min-h-0 flex-1 overflow-hidden">
        <Workspace />
      </main>
      <CommandPalette
        open={palette}
        onOpenChange={setPalette}
        onShortcuts={() => setShortcuts(true)}
      />
      <ShortcutsDialog open={shortcuts} onOpenChange={setShortcuts} />
    </div>
  )
}

// Keep the inbox mounted across review links. The picker is a route-backed dialog;
// on narrow screens a selected review replaces the list rather than squeezing it.
function Workspace() {
  const path = useLocation({ select: (l) => l.pathname })
  const picking = path === '/new'
  if (!picking && path !== '/reviews' && !path.startsWith('/reviews/')) {
    return <Outlet />
  }
  return <InboxWorkspace picking={picking} />
}

function InboxWorkspace({ picking }: { picking: boolean }) {
  const desktop = useMediaQuery(DESK_QUERY)
  const { explicit: id, focused, onboarding, pane } = useInboxNavigation(desktop)
  const showList = !onboarding && !focused && (desktop || !id)
  const showDetail = onboarding || desktop || Boolean(id)
  return (
    <>
      <ReviewDesk
        count={pane.reviews.length}
        focused={focused || (!desktop && Boolean(id))}
        onboarding={onboarding}
        list={showList ? <ReviewListPane {...pane} /> : null}
      >
        {showDetail && (picking ? <ReviewHome picking /> : <Outlet />)}
      </ReviewDesk>
      {picking && <Outlet />}
    </>
  )
}
