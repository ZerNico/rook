import { connectedHost } from '../../lib/code-host'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode, Ref } from 'react'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import type { Repository } from '@rook/core'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@ui-sdk/react/menu'
import {
  ArrowLeftIcon,
  BookMarkedIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  ExternalLinkIcon,
  GitPullRequestIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  TriangleAlertIcon,
  ZapIcon,
} from 'lucide-react'
import { GithubConnectForm, RegisterHelp } from '../../components/github-connect'
import { ConfirmDialog } from '../../components/confirm-dialog'
import { ErrorPanel } from '../../components/route-states'
import { Dialog, DialogTitle, DialogContent, DialogDescription } from '../../components/ui/dialog'
import { PathFiltersDialog } from '../../components/path-filters'
import {
  BRANCH_CHOICES,
  BRANCH_NOTES,
  BranchPatternsDialog,
  branchChoice,
  branchesFor,
  patternSummary,
} from '../../components/base-branches'
import type { BranchChoice } from '../../components/base-branches'
import { SkipRulesDialog, skipSummary } from '../../components/skip-rules'
import {
  ProgressControls,
  ThreadRepliesControl,
  ThreadResolutionControl,
  progressChoices,
  progressSummary,
} from '../../components/progress-controls'
import { LearningsManager, ReplyUsage, learningsSummary } from '../../components/learnings'
import type { LearningFilter } from '../../components/learnings'
import { RepositoryDefaults } from '../../components/repository-defaults'
import {
  MODES,
  MODE_SHORT,
  SUMMARIES,
  SUMMARY_NOTES,
  SUMMARY_SHORT,
  modeOf,
  summaryOf,
} from '../../components/repository-options'
import type { Mode, Summary } from '../../components/repository-options'
import { SheetCard, SheetEmpty } from '../../components/settings-sheet'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Skeleton } from '../../components/ui/skeleton'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import { Spinner } from '../../components/ui/spinner'
import { errorMessage } from '../../lib/api'
import { FormError } from '../../components/form'
import {
  learningsQuery,
  repositoryDefaultsQuery,
  statusQuery,
  threadRepliesQuery,
  useEnableWebhook,
  usePatchRepository,
  useSetBaseBranches,
  useSetDescriptionSummary,
  useSetReplyInThreads,
  useSetRepositoryProgress,
  useSetThreadResolution,
  useSyncRepositories,
} from '../../lib/queries'
import { useRegistrationReturn } from '../../lib/registration'
import { useOnReturn } from '../../lib/return-sync'
import { searchString } from '../../lib/search'
import { useSnapshot } from '../../lib/use-snapshot'
import { cn } from '../../lib/utils'

/** GitHub returns from App registration with a one-time code and Rook's state. */
interface RepositoriesSearch {
  code?: string
  state?: string
  /** The repository whose settings are open. On a phone, its settings replace the list. */
  repo?: string
  /** The list filter, kept while moving between the list and one repository. */
  q?: string
  /** A part of the selected repository's settings shown in place of the rest. */
  panel?: 'learnings'
  /** Which learnings the manager lists. */
  show?: Exclude<LearningFilter, 'all'>
}

export const Route = createFileRoute('/_app/repositories')({
  validateSearch: (s: unknown): RepositoriesSearch => ({
    code: searchString(s, 'code')?.slice(0, 100),
    state: searchString(s, 'state')?.slice(0, 100),
    repo: searchString(s, 'repo')?.slice(0, 200),
    q: searchString(s, 'q')?.slice(0, 200) || undefined,
    panel: searchString(s, 'panel') === 'learnings' ? 'learnings' : undefined,
    show: (['pending', 'active', 'disabled'] as const).find((v) => v === searchString(s, 'show')),
  }),
  component: RepositoriesPage,
})

/** GitHub's App settings page for a personal App. Organization Apps live under the org. */
const appSettingsUrl = (slug: string) => `https://github.com/settings/apps/${slug}`

/** The phone layout shows one screen at a time. Matches Tailwind's `md` breakpoint. */
const isPhone = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(max-width: 767px)').matches

/** Where the phone list was scrolled to before a repository opened, per tab. */
let listScroll: number | undefined

function RepositoriesPage() {
  const status = useQuery(statusQuery)
  const snapshot = useSnapshot()
  const sync = useSyncRepositories()
  const host = connectedHost(status.data)
  const search = Route.useSearch()
  const navigate = useNavigate()
  const scroller = useRef<HTMLDivElement>(null)
  const registration = useRegistrationReturn(
    search,
    () => void navigate({ to: '/repositories', search: {}, replace: true }),
    () => sync.mutate(),
  )
  // Sync once when the user comes back from installing the App on more repositories.
  const syncOnReturn = useOnReturn(() => {
    if (!sync.isPending) {
      sync.mutate()
    }
  })
  const repos = snapshot.data?.repositories ?? []
  const query = search.q ?? ''
  const needle = query.trim().toLowerCase()
  const shown = needle ? repos.filter((r) => r.fullName.toLowerCase().includes(needle)) : repos
  const opened = search.repo ? repos.find((r) => r.id === search.repo) : undefined
  const selected = opened ?? shown[0]
  const checksDenied = Boolean(status.data?.host?.checksDenied && host?.github)

  // Coming back to the phone list restores where it was. Opening a repository starts at the top.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || !isPhone()) {
      return
    }
    if (search.repo) {
      el.scrollTop = 0
    } else if (listScroll !== undefined) {
      el.scrollTop = listScroll
      listScroll = undefined
    }
  }, [search.repo])

  const header = (
    <header
      className={cn(
        'mx-auto flex w-full max-w-[1140px] flex-wrap items-end justify-between gap-x-6 gap-y-4 px-4 pt-5 pb-5 sm:px-8 sm:pt-12 sm:pb-6',
        search.repo && 'max-md:hidden',
      )}
    >
      <div className="min-w-0 flex-1 basis-full sm:basis-72">
        <h1 className="text-[1.75rem] leading-tight font-semibold tracking-[-0.04em] sm:text-[2rem]">
          Repositories
        </h1>
        {host && <DefaultsLine />}
      </div>
      {host && (
        <div className="flex w-full flex-wrap gap-2 sm:w-auto [&>*]:max-sm:h-11 [&>*]:max-sm:flex-1">
          <Button variant="outline" onClick={() => sync.mutate()} disabled={sync.isPending}>
            {sync.isPending ? <Spinner /> : <RefreshCwIcon data-icon="inline-start" />}
            Sync from {host.label}
          </Button>
          {host.github && (
            <Button
              variant="outline"
              onClick={syncOnReturn}
              render={
                <a
                  href={`https://github.com/apps/${host.slug}/installations/new`}
                  target="_blank"
                  rel="noreferrer noopener"
                />
              }
            >
              <PlusIcon data-icon="inline-start" />
              Add repositories
            </Button>
          )}
        </div>
      )}
    </header>
  )

  return (
    <div ref={scroller} className="h-full overflow-y-auto">
      {header}
      <div className="mx-auto w-full max-w-[1140px] px-4 pb-16 sm:px-8">
        {registration.pending && (
          <p role="status" className="mb-4 flex items-center gap-2 text-[0.86rem]">
            <Spinner />
            Connecting your new GitHub App…
          </p>
        )}
        {registration.error && (
          <div className="mb-4">
            <FormError>{registration.error}</FormError>
          </div>
        )}
        {status.isPending ? (
          <Skeleton className="h-40 w-full rounded-[13px]" />
        ) : status.isError ? (
          <ErrorPanel error={status.error} onRetry={() => void status.refetch()} />
        ) : !host ? (
          <SheetCard className="py-6">
            <section aria-labelledby="gh-connect" className="grid gap-8 lg:grid-cols-2 lg:gap-12">
              <div>
                <h2 id="gh-connect" className="mb-3 text-[1rem] font-semibold tracking-[-0.02em]">
                  Connect a GitHub App
                </h2>
                <RegisterHelp />
              </div>
              <div className="min-w-0 lg:max-w-md">
                <GithubConnectForm />
              </div>
            </section>
          </SheetCard>
        ) : (
          <>
            {sync.isError && (
              <p role="alert" className="mb-4 text-[0.86rem] text-destructive">
                {errorMessage(sync.error)}
              </p>
            )}
            {checksDenied && host.github && (
              <div
                role="note"
                className={cn(
                  'mb-5 flex flex-col gap-2 rounded-[10px] border border-warning/35 bg-warning/10 px-4 py-3 text-[0.84rem] leading-snug text-warning sm:flex-row sm:items-center sm:gap-3',
                  search.repo && 'max-md:hidden',
                )}
              >
                <TriangleAlertIcon aria-hidden className="hidden size-[18px] shrink-0 sm:block" />
                <p className="min-w-0 flex-1">
                  <strong className="font-semibold">GitHub blocked a status check.</strong> Give the
                  app read and write access to Checks, then approve the change on the installation.
                </p>
                <a
                  className="inline-flex shrink-0 items-center gap-1 font-medium underline underline-offset-3"
                  href={`${appSettingsUrl(host.slug)}/permissions`}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  Open app permissions
                  <ExternalLinkIcon aria-hidden className="size-3.5" />
                </a>
              </div>
            )}
            {snapshot.isPending ? (
              <Skeleton className="h-48 w-full rounded-[13px]" />
            ) : snapshot.isError && !snapshot.data ? (
              <ErrorPanel error={snapshot.error} onRetry={() => void snapshot.refetch()} />
            ) : (
              <div className="items-start gap-5 md:grid md:grid-cols-[minmax(0,32%)_minmax(0,1fr)]">
                <aside className={cn('min-w-0', search.repo && 'max-md:hidden')}>
                  {repos.length === 0 ? (
                    <SheetEmpty icon={BookMarkedIcon} title="No repositories yet">
                      {host.github
                        ? 'Choose Add repositories to install your GitHub App on the repositories you want reviewed. Rook syncs when you come back.'
                        : 'Grant access to a repository, then sync.'}
                    </SheetEmpty>
                  ) : (
                    <RepositoryList
                      repos={repos}
                      shown={shown}
                      query={query}
                      selected={selected?.id}
                      onQuery={(q) =>
                        void navigate({
                          to: '/repositories',
                          search: { repo: search.repo, q: q || undefined },
                          replace: true,
                        })
                      }
                      onOpen={() => {
                        if (isPhone()) {
                          listScroll = scroller.current?.scrollTop
                        }
                      }}
                    />
                  )}
                  <HostRows host={host} webhook={status.data?.host?.webhook} />
                </aside>
                {selected && (
                  <div className={cn('min-w-0 max-md:mt-0', !search.repo && 'max-md:hidden')}>
                    <RepoSettings
                      key={selected.id}
                      repo={selected}
                      query={query}
                      slug={host.slug}
                      checksDenied={checksDenied}
                    />
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

/** The settings a sync gives a repository the first time it finds one, and their editor. */
function DefaultsLine() {
  const defaults = useQuery(repositoryDefaultsQuery)
  const [open, setOpen] = useState(false)
  const current = defaults.data
  return (
    <p className="mt-1.5 flex flex-wrap items-baseline gap-x-2.5 gap-y-1 text-[0.86rem] leading-snug text-muted-foreground">
      {current && (
        <span>
          New repositories: {MODE_SHORT[current.mode]} · {SUMMARY_SHORT[current.summary]}
        </span>
      )}
      <button
        type="button"
        className="inline-flex min-h-8 items-center font-medium text-primary underline-offset-3 outline-none hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen(true)}
      >
        Edit defaults
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
          <DialogTitle className="pr-6 text-lg font-semibold">New repositories</DialogTitle>
          <DialogDescription className="text-sm text-muted-foreground">
            What Rook sets up when it finds a repository for the first time. Existing repositories
            keep their settings.
          </DialogDescription>
          <RepositoryDefaults bare />
        </DialogContent>
      </Dialog>
    </p>
  )
}

function RepositoryList({
  repos,
  shown,
  query,
  selected,
  onQuery,
  onOpen,
}: {
  repos: Array<Repository>
  shown: Array<Repository>
  query: string
  selected: string | undefined
  onQuery: (q: string) => void
  onOpen: () => void
}) {
  const filtering = query.trim() !== ''
  return (
    <div className="overflow-hidden rounded-[13px] border border-border bg-card">
      {repos.length > 1 && (
        <div className="border-b border-hair p-2.5 md:p-3">
          <div className="relative">
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              aria-label="Filter repositories"
              placeholder="Filter repositories"
              autoComplete="off"
              spellCheck={false}
              value={query}
              onChange={(e) => onQuery(e.target.value)}
              className="h-10 bg-muted pr-16 pl-8 md:h-9"
            />
            <span
              role="status"
              className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-[0.76rem] text-muted-foreground tabular-nums"
            >
              <span aria-hidden>
                {filtering ? `${shown.length} of ${repos.length}` : repos.length}
              </span>
              <span className="sr-only">
                {filtering
                  ? `${shown.length} of ${repos.length} repositories shown`
                  : `${repos.length} repositories`}
              </span>
            </span>
          </div>
        </div>
      )}
      {shown.length === 0 ? (
        <p className="px-5 py-8 text-center text-[0.88rem] text-muted-foreground">
          No matching repositories.
        </p>
      ) : (
        <ul aria-label="Repositories" className="m-0 list-none space-y-0.5 p-1.5">
          {shown.map((r) => (
            <RepositoryItem
              key={r.id}
              repo={r}
              query={query}
              current={r.id === selected}
              onOpen={onOpen}
            />
          ))}
        </ul>
      )}
    </div>
  )
}

/** Owner dimmed, name in full: long names wrap instead of widening the page. */
function RepoName({ fullName, className }: { fullName: string; className?: string }) {
  const slash = fullName.indexOf('/')
  return (
    <span
      className={cn(
        'font-mono font-semibold tracking-[-0.02em] [overflow-wrap:anywhere]',
        className,
      )}
    >
      {slash > 0 && (
        <span className="font-normal text-muted-foreground">{fullName.slice(0, slash + 1)}</span>
      )}
      {slash > 0 ? fullName.slice(slash + 1) : fullName}
    </span>
  )
}

function RepositoryItem({
  repo,
  query,
  current,
  onOpen,
}: {
  repo: Repository
  query: string
  current: boolean
  onOpen: () => void
}) {
  return (
    <li>
      <Link
        to="/repositories"
        search={{ repo: repo.id, q: query || undefined }}
        aria-current={current ? 'true' : undefined}
        data-repo-id={repo.id}
        onClick={onOpen}
        className={cn(
          'group flex min-h-[3.75rem] items-center gap-3 rounded-lg px-3 py-2 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring',
          current && 'md:bg-accent-soft md:hover:bg-accent-soft',
        )}
      >
        <BookMarkedIcon
          aria-hidden
          className={cn('size-[17px] shrink-0 text-muted-foreground', current && 'md:text-primary')}
        />
        <span className="min-w-0 flex-1">
          <RepoName
            fullName={repo.fullName}
            className={cn('block text-[0.88rem] leading-snug', current && 'md:text-primary')}
          />
          <span className="mt-0.5 block text-[0.78rem] text-muted-foreground">
            {MODE_SHORT[modeOf(repo)]}
          </span>
        </span>
        {current && (
          <CheckIcon aria-hidden className="hidden size-4 shrink-0 text-primary md:block" />
        )}
        <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground md:hidden" />
      </Link>
    </li>
  )
}

/** The connected App and instant updates, as two compact rows under the list. */
function HostRows({
  host,
  webhook,
}: {
  host: NonNullable<ReturnType<typeof connectedHost>>
  webhook?: { url: string; lastDeliveryAt?: string }
}) {
  const [manage, setManage] = useState<'credentials' | 'register'>()
  return (
    <section aria-labelledby="host-rows" className="mt-6">
      <h2 id="host-rows" className="mb-2.5 ml-0.5 text-[0.94rem] font-semibold tracking-[-0.02em]">
        {host.github ? 'GitHub App' : host.label}
      </h2>
      <div className="divide-y divide-hair overflow-hidden rounded-[13px] border border-border bg-card">
        <div className="flex items-start gap-2.5 px-4 py-3.5">
          <CircleCheckIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
          <div className="min-w-0 flex-1 text-[0.86rem]">
            <p className="font-medium [overflow-wrap:anywhere]">Connected as {host.slug}</p>
            <p className="mt-0.5 text-[0.8rem] text-muted-foreground">{host.identity}</p>
            {host.github && (
              <Menu>
                <MenuTrigger className="mt-1 inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-sm text-[0.84rem] font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">
                  Manage app
                  <ChevronDownIcon aria-hidden className="size-3.5" />
                </MenuTrigger>
                <MenuContent
                  align="start"
                  sideOffset={6}
                  className="z-50 w-56 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg outline-none"
                >
                  <MenuItem
                    value="settings"
                    className={menuItem}
                    onSelect={() =>
                      void window.open(appSettingsUrl(host.slug), '_blank', 'noopener,noreferrer')
                    }
                  >
                    App settings
                    <ExternalLinkIcon aria-hidden className="ml-auto" />
                  </MenuItem>
                  <MenuItem
                    value="credentials"
                    className={menuItem}
                    onSelect={() => setManage('credentials')}
                  >
                    Replace credentials
                  </MenuItem>
                  <MenuSeparator className="my-1 h-px bg-border" />
                  <MenuItem
                    value="register"
                    className={menuItem}
                    onSelect={() => setManage('register')}
                  >
                    Register another App
                  </MenuItem>
                </MenuContent>
              </Menu>
            )}
          </div>
        </div>
        {host.github && <InstantUpdates slug={host.slug} webhook={webhook} />}
      </div>
      <Dialog
        open={Boolean(manage)}
        onOpenChange={(open) => {
          if (!open) {
            setManage(undefined)
          }
        }}
      >
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
          <DialogTitle className="pr-6 text-lg font-semibold">
            {manage === 'register' ? 'Register another App' : 'Replace GitHub App credentials'}
          </DialogTitle>
          <DialogDescription className="text-sm text-muted-foreground">
            {manage === 'register'
              ? 'Register and install the new App before replacing your existing credentials.'
              : `Currently connected as ${host.slug}.`}
          </DialogDescription>
          {manage === 'register' ? (
            <RegisterHelp />
          ) : (
            <GithubConnectForm onDone={() => setManage(undefined)} />
          )}
        </DialogContent>
      </Dialog>
    </section>
  )
}

const menuItem =
  'flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-sm outline-none focus:bg-accent data-highlighted:bg-accent hover:bg-accent [&_svg]:size-3.5 [&_svg]:text-muted-foreground'

/**
 * Webhook wake-ups. Rook can point the App's webhook here, but GitHub's API can't switch it on or
 * pick events, so the last two steps happen on GitHub.
 */
function InstantUpdates({
  slug,
  webhook,
}: {
  slug: string
  webhook?: { url: string; lastDeliveryAt?: string }
}) {
  const enable = useEnableWebhook()
  const last = webhook?.lastDeliveryAt ? new Date(webhook.lastDeliveryAt) : undefined
  const lastLabel =
    last && !Number.isNaN(last.getTime())
      ? last.toLocaleString(undefined, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        })
      : undefined
  return (
    <div className="flex items-start gap-2.5 px-4 py-3.5">
      <ZapIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
      <div className="min-w-0 flex-1 text-[0.86rem]">
        <h3 className="font-medium">Instant updates</h3>
        <p className="mt-0.5 text-[0.8rem] leading-snug text-muted-foreground">
          {webhook
            ? lastLabel
              ? `Last update from GitHub ${lastLabel}.`
              : 'Waiting for the first update from GitHub.'
            : 'Rook checks GitHub every 30 seconds.'}
        </p>
        {webhook && !lastLabel && (
          <ol className="mt-1.5 list-decimal space-y-1 pl-4 text-[0.78rem] leading-snug text-muted-foreground">
            <li>
              In your{' '}
              <a
                className="text-primary hover:underline"
                href={appSettingsUrl(slug)}
                target="_blank"
                rel="noreferrer noopener"
              >
                App settings on GitHub
              </a>
              , tick Active under Webhook.
            </li>
            <li>
              Subscribe to Pull request, Issue comment and Pull request review comment events, then
              save.
            </li>
          </ol>
        )}
        {webhook && !lastLabel && (
          <p className="mt-1 text-[0.76rem] text-muted-foreground [overflow-wrap:anywhere]">
            Webhook address <span className="font-mono text-foreground">{webhook.url}</span>
          </p>
        )}
        <button
          type="button"
          disabled={enable.isPending}
          onClick={() => enable.mutate()}
          className="mt-1 inline-flex min-h-8 items-center gap-1.5 rounded-sm text-[0.84rem] font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        >
          {enable.isPending && <Spinner />}
          {webhook ? 'Set up again' : 'Set up instant updates'}
          {!enable.isPending && <ChevronRightIcon aria-hidden className="size-3.5" />}
        </button>
        {enable.isError && <FormError>{errorMessage(enable.error)}</FormError>}
      </div>
    </div>
  )
}

/**
 * What the review mode covers. Turning Automatic on stamps a start time: pull requests already
 * open are skipped, newer ones and their pushes are followed. Enabled repositories without a start
 * time predate that and still follow pull requests that were already open.
 */
function modeNote(repo: Repository, mode: Mode): string {
  if (mode === 'manual') {
    return 'Rook reviews only when you ask. Turning on automatic reviews skips pull requests that are already open.'
  }
  const result = mode === 'publish' ? 'Results go to GitHub.' : 'Results stay in Rook.'
  if (!repo.automaticSince) {
    return `Rook reviews new pull requests and ones that were already open. ${result}`
  }
  const since = new Date(repo.automaticSince)
  const when = Number.isNaN(since.getTime())
    ? undefined
    : since.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  return `Rook reviews pull requests opened${when ? ` since ${when}` : ' after this was turned on'} and each new push. ${result}`
}

/** A label with its control: side by side on wide screens, stacked on a phone. */
function Field({
  label,
  labelId,
  hint,
  children,
}: {
  label: string
  labelId?: string
  hint?: ReactNode
  children: ReactNode
}) {
  return (
    <div>
      <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <span id={labelId} className="text-[0.9rem] font-medium">
          {label}
        </span>
        <div className="min-w-0 sm:w-[15.5rem] sm:shrink-0">{children}</div>
      </div>
      {hint && (
        <div className="mt-1.5 text-[0.82rem] leading-snug text-muted-foreground">{hint}</div>
      )}
    </div>
  )
}

/** A summary that opens an editor, like a link with a chevron. */
function OpenButton({
  label,
  children,
  onClick,
  ref,
}: {
  label: string
  children: ReactNode
  onClick: () => void
  ref?: Ref<HTMLButtonElement>
}) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      onClick={onClick}
      className="flex min-h-10 w-full items-center justify-between gap-2 rounded-md text-left text-[0.84rem] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 sm:justify-end"
    >
      <span className="min-w-0">{children}</span>
      <ChevronRightIcon aria-hidden className="size-4 shrink-0" />
    </button>
  )
}

function SettingsSelect<T extends string>({
  label,
  labelledBy,
  value,
  options,
  disabled,
  onChange,
}: {
  label?: string
  labelledBy?: string
  value: T
  options: Array<{ value: T; label: string }>
  disabled?: boolean
  onChange: (value: T) => void
}) {
  return (
    <Select
      items={options}
      value={value}
      onValueChange={(v) => {
        const picked = options.find((o) => o.value === v)
        if (picked) {
          onChange(picked.value)
        }
      }}
      disabled={disabled}
    >
      <SelectTrigger
        aria-label={label}
        aria-labelledby={label ? undefined : labelledBy}
        className="h-11 w-full sm:h-9"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function Section({ title, children }: { title?: string; children: ReactNode }) {
  const id = useId()
  return (
    <section
      aria-labelledby={title ? id : undefined}
      className="space-y-4 px-4 py-4 sm:px-6 sm:py-5"
    >
      {title && (
        <h3 id={id} className="text-[0.95rem] font-semibold tracking-[-0.02em]">
          {title}
        </h3>
      )}
      {children}
    </section>
  )
}

function RepoSettings({
  repo,
  query,
  slug,
  checksDenied,
}: {
  repo: Repository
  query: string
  slug?: string
  checksDenied: boolean
}) {
  const patch = usePatchRepository()
  const descriptionPatch = useSetDescriptionSummary()
  const progressPatch = useSetRepositoryProgress()
  const resolvePatch = useSetThreadResolution()
  const repliesPatch = useSetReplyInThreads()
  const learnings = useQuery(learningsQuery(repo.id))
  const replies = useQuery({
    ...threadRepliesQuery(repo.id),
    enabled: repo.enabled && repo.publish,
  })
  const navigate = useNavigate()
  const learningsHeading = useRef<HTMLHeadingElement>(null)
  const learningsButton = useRef<HTMLButtonElement>(null)
  const returning = useRef(false)
  const branchesPatch = useSetBaseBranches()
  const [confirmPost, setConfirmPost] = useState(false)
  const [confirmDescription, setConfirmDescription] = useState(false)
  const [editFilters, setEditFilters] = useState(false)
  const [editPatterns, setEditPatterns] = useState(false)
  const [editSkip, setEditSkip] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const search = Route.useSearch()
  const ids = useId()

  // On a phone, opening a repository moves focus to its settings instead of a hidden list item.
  useEffect(() => {
    if (search.repo === repo.id && isPhone() && !search.panel) {
      heading.current?.focus()
    }
  }, [search.repo, repo.id, search.panel])

  // Back from learnings, focus returns to the field that opened them.
  useEffect(() => {
    if (!search.panel && returning.current) {
      returning.current = false
      learningsButton.current?.focus()
    }
  }, [search.panel])

  const openLearnings = () =>
    void navigate({
      to: '/repositories',
      search: { repo: repo.id, q: query || undefined, panel: 'learnings' },
    })
  const closeLearnings = () => {
    returning.current = true
    void navigate({ to: '/repositories', search: { repo: repo.id, q: query || undefined } })
  }

  const mode = modeOf(repo)
  const summary: Summary = summaryOf(repo)
  const branches = branchChoice(repo.baseBranches)
  const choices = progressChoices(repo)
  const progress = progressSummary(choices)
  const filterCount = repo.pathFilters?.length ?? 0

  const apply = (enabled: boolean, publish: boolean) =>
    patch.mutate({ id: repo.id, enabled, publish: enabled ? publish : false })

  const chooseMode = (next: Mode) => {
    if (next === mode) {
      return
    }
    if (next === 'publish') {
      setConfirmPost(true)
    } else {
      apply(next === 'private', false)
    }
  }

  const chooseSummary = (next: Summary) => {
    if (next === summary) {
      return
    }
    descriptionPatch.reset()
    if (next === 'description') {
      setConfirmDescription(true)
    } else if (next === 'disabled') {
      descriptionPatch.mutate({ id: repo.id, descriptionSummary: false, summaryDisabled: true })
    } else {
      descriptionPatch.mutate({ id: repo.id, descriptionSummary: false })
    }
  }

  const chooseBranches = (next: BranchChoice) => {
    branchesPatch.reset()
    if (next === 'custom') {
      // Patterns need an explicit save, so the editor decides.
      setEditPatterns(true)
    } else if (next !== branches) {
      branchesPatch.mutate({ id: repo.id, baseBranches: branchesFor(next) })
    }
  }

  return (
    <article aria-labelledby={`${ids}-name`}>
      <div className="mb-4 md:hidden">
        <Link
          to="/repositories"
          search={{ q: query || undefined }}
          aria-label="Back to repositories"
          className="inline-flex min-h-10 items-center gap-1.5 text-[0.88rem] font-medium text-primary outline-none hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeftIcon aria-hidden className="size-4" />
          Repositories
        </Link>
      </div>
      <div
        role="group"
        aria-label={`Settings for ${repo.fullName}`}
        className="overflow-hidden rounded-[13px] border border-border bg-card"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 border-b border-border px-4 py-4 sm:px-6">
          <h2
            id={`${ids}-name`}
            ref={heading}
            tabIndex={-1}
            className="min-w-0 text-[1rem] outline-none sm:text-[1.05rem]"
          >
            <RepoName fullName={repo.fullName} />
          </h2>
          <div className="flex w-full items-center gap-2 sm:w-auto sm:gap-4 [&>*]:max-sm:h-11 [&>*]:max-sm:flex-1">
            <Link
              to="/repositories/$repoId/reviews"
              params={{ repoId: repo.id }}
              search={{ term: undefined }}
              aria-label={`View reviews for ${repo.fullName}`}
              className="inline-flex items-center justify-center gap-1 rounded-lg text-[0.86rem] font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring max-sm:border max-sm:border-border max-sm:bg-muted"
            >
              View reviews <span aria-hidden>→</span>
            </Link>
            <Button
              variant="outline"
              aria-label={`New review for ${repo.fullName}`}
              render={<Link to="/new" search={{ repo: repo.id }} />}
            >
              <PlusIcon data-icon="inline-start" />
              New review
            </Button>
          </div>
        </div>
        {search.panel === 'learnings' ? (
          <LearningsManager
            repo={repo}
            filter={search.show ?? 'all'}
            onFilter={(next) =>
              void navigate({
                to: '/repositories',
                search: {
                  repo: repo.id,
                  q: query || undefined,
                  panel: 'learnings',
                  show: next === 'all' ? undefined : next,
                },
                replace: true,
              })
            }
            onBack={closeLearnings}
            headingRef={learningsHeading}
          />
        ) : (
          <div className="divide-y divide-border">
            <Section>
              <Field label="Review mode" hint={modeNote(repo, mode)}>
                <SettingsSelect
                  label={`Reviews for ${repo.fullName}`}
                  value={mode}
                  options={MODES}
                  disabled={patch.isPending}
                  onChange={chooseMode}
                />
              </Field>
              {patch.isError && (
                <p role="alert" className="text-[0.8rem] text-destructive">
                  {errorMessage(patch.error)}
                </p>
              )}
            </Section>
            <Section title="Automatic reviews">
              <Field
                label="Target branches"
                hint={
                  <>
                    {BRANCH_NOTES[editPatterns ? 'custom' : branches]}
                    {branchesPatch.isError && !editPatterns && (
                      <span role="alert" className="mt-1 block text-destructive">
                        {errorMessage(branchesPatch.error)}
                      </span>
                    )}
                  </>
                }
              >
                <SettingsSelect
                  label={`Target branches for ${repo.fullName}`}
                  value={editPatterns ? 'custom' : branches}
                  options={BRANCH_CHOICES}
                  disabled={branchesPatch.isPending}
                  onChange={chooseBranches}
                />
              </Field>
              {branches === 'custom' && (
                <Field label="Branch patterns">
                  <OpenButton
                    label={`Edit branch patterns for ${repo.fullName}`}
                    onClick={() => setEditPatterns(true)}
                  >
                    {patternSummary(repo.baseBranches)}
                  </OpenButton>
                </Field>
              )}
              <Field label="Skip pull requests">
                <OpenButton
                  label={`Edit skipped pull requests for ${repo.fullName}`}
                  onClick={() => setEditSkip(true)}
                >
                  {skipSummary(repo)}
                </OpenButton>
              </Field>
            </Section>
            <Section>
              <Field label="Path filters" hint="Limit which files Rook reads in any review.">
                <OpenButton
                  label={`Edit path filters for ${repo.fullName}`}
                  onClick={() => setEditFilters(true)}
                >
                  {filterCount === 0
                    ? 'No extra filters'
                    : filterCount === 1
                      ? '1 filter'
                      : `${filterCount} filters`}
                </OpenButton>
              </Field>
              <Field
                label="Learnings"
                hint="Guidance people with write access taught Rook in its review threads."
              >
                <OpenButton
                  ref={learningsButton}
                  label={`Learnings for ${repo.fullName}: ${learnings.isError ? 'couldn’t load' : learningsSummary(learnings.data?.items)}`}
                  onClick={openLearnings}
                >
                  {learnings.isError ? 'Couldn’t load' : learningsSummary(learnings.data?.items)}
                </OpenButton>
              </Field>
            </Section>
            <Section title="Publishing on GitHub">
              <Field
                label="Summary placement"
                labelId={`${ids}-summary`}
                hint={
                  <>
                    {SUMMARY_NOTES[summary]}
                    {descriptionPatch.isError && !confirmDescription && (
                      <span role="alert" className="mt-1 block text-destructive">
                        {errorMessage(descriptionPatch.error)}
                      </span>
                    )}
                  </>
                }
              >
                <SettingsSelect
                  labelledBy={`${ids}-summary`}
                  value={summary}
                  options={SUMMARIES}
                  disabled={descriptionPatch.isPending}
                  onChange={chooseSummary}
                />
              </Field>
              <div className="border-t border-hair pt-4">
                <ProgressControls
                  repo={repo}
                  checksDenied={checksDenied}
                  publishing={mode === 'publish'}
                  pending={progressPatch.isPending}
                  onChange={(next) => {
                    progressPatch.mutate({ id: repo.id, ...next })
                  }}
                />
                {progressPatch.isError && (
                  <p role="alert" className="mt-1 text-[0.8rem] text-destructive">
                    {errorMessage(progressPatch.error)}
                  </p>
                )}
              </div>
              <div className="border-t border-hair pt-4">
                <ThreadResolutionControl
                  repo={repo}
                  publishing={mode === 'publish'}
                  pending={resolvePatch.isPending}
                  onChange={(resolveAddressed) => {
                    resolvePatch.mutate({ id: repo.id, resolveAddressed })
                  }}
                />
                {resolvePatch.isError && (
                  <p role="alert" className="mt-1 text-[0.8rem] text-destructive">
                    {errorMessage(resolvePatch.error)}
                  </p>
                )}
              </div>
              <div className="border-t border-hair pt-4">
                <ThreadRepliesControl
                  repo={repo}
                  slug={slug}
                  publishing={mode === 'publish'}
                  pending={repliesPatch.isPending}
                  onChange={(replyInThreads) => {
                    repliesPatch.mutate({ id: repo.id, replyInThreads })
                  }}
                >
                  {mode === 'publish' && replies.data && (
                    <ReplyUsage totals={replies.data.totals} />
                  )}
                </ThreadRepliesControl>
                {repliesPatch.isError && (
                  <p role="alert" className="mt-1 text-[0.8rem] text-destructive">
                    {errorMessage(repliesPatch.error)}
                  </p>
                )}
              </div>
            </Section>
          </div>
        )}
      </div>
      <PathFiltersDialog repo={repo} open={editFilters} onOpenChange={setEditFilters} />
      <BranchPatternsDialog repo={repo} open={editPatterns} onOpenChange={setEditPatterns} />
      <SkipRulesDialog repo={repo} open={editSkip} onOpenChange={setEditSkip} />
      <ConfirmDialog
        open={confirmDescription && summary !== 'description'}
        onOpenChange={setConfirmDescription}
        title="Add the summary to PR descriptions?"
        confirmLabel="Turn on"
        pending={descriptionPatch.isPending}
        error={descriptionPatch.isError ? errorMessage(descriptionPatch.error) : undefined}
        description={
          <>
            When you publish a review on <span className="font-mono">{repo.fullName}</span>, Rook
            will write its summary into the pull request description instead of a comment.
          </>
        }
        onConfirm={() =>
          descriptionPatch.mutate(
            { id: repo.id, descriptionSummary: true },
            { onSuccess: () => setConfirmDescription(false) },
          )
        }
      >
        <ul className="list-disc space-y-1 pl-5 text-[0.84rem] leading-snug text-muted-foreground">
          <li>Nothing changes on GitHub until a review is published.</li>
          <li>
            Rook edits only its own marked section. The rest of the description stays as written.
          </li>
          <li>This doesn’t turn on automatic posting. That stays a separate choice.</li>
          <li>If you turn it off later, text Rook already added stays where it is.</li>
        </ul>
      </ConfirmDialog>
      <ConfirmDialog
        open={confirmPost && mode !== 'publish'}
        onOpenChange={setConfirmPost}
        title="Let Rook post on this repository?"
        confirmLabel="Allow posting"
        description={
          <>
            For automatic reviews on <span className="font-mono">{repo.fullName}</span>, Rook will
            keep a walkthrough comment up to date and may add inline comments.{' '}
            {summary === 'description' ? (
              <strong className="font-medium text-foreground">
                Rook will also add or update its summary section in the PR description. The author’s
                text stays as it is.
              </strong>
            ) : summary === 'disabled' ? (
              'It won’t post a summary or edit the PR description.'
            ) : (
              'The summary goes in that comment. The PR description won’t change.'
            )}
          </>
        }
        onConfirm={() => {
          apply(true, true)
          setConfirmPost(false)
        }}
      >
        <ul className="list-disc space-y-1 pl-5 text-[0.84rem] leading-snug text-muted-foreground">
          <li>
            {progress
              ? `While a review runs, Rook shows ${progress} on the pull request. If the review doesn’t finish, no findings are posted.`
              : 'Progress is off, so nothing appears on the pull request while a review runs.'}
          </li>
          {choices.progressChecks && (
            <li>
              The status check needs the Checks permission on your GitHub App. Comments still post
              without it.
            </li>
          )}
          {repo.resolveAddressed !== false && (
            <li>
              When a later push fixes a finding and Rook verifies it, Rook replies in that thread
              and resolves it. You can turn this off below.
            </li>
          )}
          {repo.replyInThreads !== false && (
            <li>
              When someone with write access replies to one of Rook’s findings, Rook answers in that
              thread with your model and can save what it learns. You can turn this off below.
            </li>
          )}
          <li>Reviews you start yourself stay private until you publish them.</li>
        </ul>
        <p className="flex items-start gap-2 text-[0.84rem] leading-snug text-muted-foreground">
          <GitPullRequestIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span>
            Your GitHub App needs write access to pull requests. Rook never approves, requests
            changes or pushes code.
          </span>
        </p>
      </ConfirmDialog>
    </article>
  )
}
