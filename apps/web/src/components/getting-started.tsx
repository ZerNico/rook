import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { ArrowRightIcon, CheckIcon, InboxIcon, ServerIcon, BookMarkedIcon } from 'lucide-react'
import type { Snapshot } from '@rook/core'
import { connectedHost } from '../lib/code-host'
import { statusQuery } from '../lib/queries'
import { Button } from './ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from './ui/dialog'

const preference = 'rook:setup-dismissed'
let dismissedInTab = false
function showInitially() {
  try {
    return localStorage.getItem(preference) !== 'true'
  } catch {
    return !dismissedInTab
  }
}

function SetupGuide({
  connected,
  hasRepos,
  hasProvider,
}: {
  connected: boolean
  hasRepos: boolean
  hasProvider: boolean
}) {
  const [open, setOpen] = useState(showInitially)
  const changeOpen = (next: boolean) => {
    setOpen(next)
    if (!next) {
      dismissedInTab = true
      try {
        localStorage.setItem(preference, 'true')
      } catch {
        // Dismissal still works for this tab without browser storage.
      }
    }
  }
  const steps = [
    {
      icon: BookMarkedIcon,
      title: !connected
        ? 'Connect a GitHub App'
        : hasRepos
          ? 'Repositories synced'
          : 'Sync repositories',
      to: '/repositories',
      done: connected && hasRepos,
    },
    {
      icon: ServerIcon,
      title: hasProvider ? 'Model provider added' : 'Add a model provider',
      to: '/providers',
      done: hasProvider,
    },
  ] as const
  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger render={<Button variant="outline" />}>Set up Rook</DialogTrigger>
      <DialogContent className="max-h-[90dvh] gap-5 overflow-y-auto p-6 sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="pr-6 text-xl font-semibold tracking-tight">
            Set up Rook
          </DialogTitle>
          <DialogDescription>
            Connect your repositories and a model. Then you can turn on automatic reviews or start a
            private one yourself.
          </DialogDescription>
        </DialogHeader>
        <div className="divide-y divide-border rounded-lg border border-border">
          {steps.map(({ icon: Icon, title, to, done }) => (
            <Link
              key={to}
              to={to}
              search={{}}
              onClick={() => changeOpen(false)}
              className="flex items-center gap-3 p-3 font-medium outline-none first:rounded-t-lg last:rounded-b-lg hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="flex-1">{title}</span>
              {done ? (
                <CheckIcon className="size-4 text-success" aria-hidden />
              ) : (
                <ArrowRightIcon className="size-4 text-primary" aria-hidden />
              )}
            </Link>
          ))}
        </div>
        <DialogClose
          render={<Button variant="ghost" className="justify-self-end text-muted-foreground" />}
        >
          Skip for now
        </DialogClose>
      </DialogContent>
    </Dialog>
  )
}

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
          <SetupGuide connected={connected} hasRepos={hasRepos} hasProvider={hasProvider} />
        ) : null}
      </div>
    </div>
  )
}
