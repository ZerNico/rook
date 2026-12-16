import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { InboxIcon } from 'lucide-react'
import type { Snapshot } from '@rook/core'
import { connectedHost } from '../lib/code-host'
import { statusQuery } from '../lib/queries'
import { Button } from './ui/button'

export function EmptyInbox({ snapshot, picking }: { snapshot: Snapshot; picking: boolean }) {
  const status = useQuery(statusQuery)
  const connected = Boolean(connectedHost(status.data))
  const hasRepos = snapshot.repositories.length > 0
  const hasProvider = snapshot.providers.length > 0
  const ready = connected && hasRepos && hasProvider
  const enabled = snapshot.repositories.filter((r) => r.enabled).length
  return (
    <div className="mx-auto flex max-w-sm flex-col items-center gap-3 px-4 py-[clamp(2rem,10vh,7rem)] text-center">
      <InboxIcon className="mb-1 size-8 text-muted-foreground" strokeWidth={1.5} aria-hidden />
      <h2 className="text-xl font-semibold tracking-tight">No reviews yet</h2>
      <p className="text-sm leading-relaxed text-pretty text-muted-foreground">
        {!ready
          ? 'Your reviews will appear here.'
          : enabled > 0
            ? `Automatic reviews are on for ${enabled} ${enabled === 1 ? 'repository' : 'repositories'}. Eligible pull requests will appear here.`
            : 'Start a private review or choose which repositories Rook reviews automatically.'}
      </p>
      <div className="mt-2">
        {ready ? (
          <Button variant="outline" render={<Link to="/repositories" search={{}} />}>
            {enabled > 0 ? 'Manage repositories' : 'Set up automatic reviews'}
          </Button>
        ) : !picking && status.data ? (
          <Button render={<Link to="/welcome" search={{}} />}>Set up Rook</Button>
        ) : null}
      </div>
    </div>
  )
}
