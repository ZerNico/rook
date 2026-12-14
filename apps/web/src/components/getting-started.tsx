import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { ArrowRightIcon, CheckIcon } from 'lucide-react'
import { statusQuery } from '../lib/queries'
import { useSnapshot } from '../lib/use-snapshot'
import { cn } from '../lib/utils'

type Dest = '/repositories' | '/providers' | '/new'

/** A checklist derived from real server state. Nothing here is a guess or a placeholder. */
export function GettingStarted() {
  const status = useQuery(statusQuery)
  const { data } = useSnapshot()
  if (!status.data || !data) {
    return null
  }

  const steps: Array<{ title: string; detail: string; done: boolean; to: Dest; cta: string }> = [
    {
      title: 'Connect your GitHub App',
      detail: 'Read access is enough for private reviews.',
      done: Boolean(status.data.host ?? status.data.github),
      to: '/repositories',
      cta: 'Connect',
    },
    {
      title: 'Add a provider',
      detail: 'Use an OpenAI-compatible model endpoint.',
      done: data.providers.length > 0,
      to: '/providers',
      cta: 'Add provider',
    },
    {
      title: 'Sync repositories',
      detail: 'Import the repositories your GitHub App can access.',
      done: data.repositories.length > 0,
      to: '/repositories',
      cta: 'Sync',
    },
    {
      title: 'Review a pull request',
      detail: 'Your first review stays private.',
      done: data.reviews.length > 0,
      to: '/new',
      cta: 'New review',
    },
  ]
  const next = steps.findIndex((s) => !s.done)
  if (next === -1) {
    return null
  }

  return (
    <ol className="m-0 list-none divide-y divide-border rounded-xl border border-border bg-card px-5 shadow-xs">
      {steps.map((s, i) => (
        <li
          key={s.title}
          className="grid grid-cols-[auto_1fr] items-start gap-x-3 gap-y-2 py-4 sm:grid-cols-[auto_1fr_auto]"
        >
          <span
            className={cn(
              'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border text-[0.7rem] font-medium tnum',
              s.done
                ? 'border-success/40 bg-success/10 text-success'
                : i === next
                  ? 'border-primary text-primary'
                  : 'border-border text-muted-foreground',
            )}
          >
            {s.done ? <CheckIcon aria-hidden className="size-3" /> : i + 1}
          </span>
          <div className="min-w-0 flex-1">
            <p className={cn('text-[0.92rem] font-medium', s.done && 'text-muted-foreground')}>
              {s.title}
            </p>
            {i === next && (
              <p className="mt-0.5 text-[0.84rem] leading-snug text-muted-foreground">{s.detail}</p>
            )}
          </div>
          {!s.done && (i === next || i === 1) && (
            <Link
              to={s.to}
              search={{}}
              className={cn(
                'col-start-2 inline-flex h-8 items-center justify-self-start gap-1.5 rounded-md px-3 text-[0.84rem] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/50 sm:col-start-3 sm:self-center',
                i === next
                  ? 'bg-primary text-primary-foreground hover:bg-primary/85'
                  : 'border border-border hover:bg-accent',
              )}
            >
              {s.cta}
              <ArrowRightIcon aria-hidden className="size-3.5" />
            </Link>
          )}
        </li>
      ))}
    </ol>
  )
}
