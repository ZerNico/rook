import { connectedHost } from '../../lib/code-host'
import { useState } from 'react'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import type { Repository } from '@rook/core'
import {
  BookMarkedIcon,
  CircleCheckIcon,
  ExternalLinkIcon,
  GitPullRequestIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ZapIcon,
} from 'lucide-react'
import { PageBody, PageHeader } from '../../components/shell'
import { GithubConnectForm, RegisterHelp } from '../../components/github-connect'
import { ConfirmDialog } from '../../components/confirm-dialog'
import { ErrorPanel } from '../../components/route-states'
import { Dialog, DialogTitle, DialogContent, DialogDescription } from '../../components/ui/dialog'
import { PathFiltersDialog } from '../../components/path-filters'
import { BaseBranchesDialog, branchSummary } from '../../components/base-branches'
import { SkipRulesDialog, skipSummary } from '../../components/skip-rules'
import {
  ProgressControls,
  progressChoices,
  progressSummary,
} from '../../components/progress-controls'
import { SelectField } from '../../components/select-field'
import { MODES, SUMMARIES, SUMMARY_NOTES } from '../../components/repository-options'
import type { Mode, Summary } from '../../components/repository-options'
import {
  RowBadge,
  Sheet,
  SheetCard,
  SheetEmpty,
  SheetSection,
} from '../../components/settings-sheet'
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
  statusQuery,
  useEnableWebhook,
  usePatchRepository,
  useSetDescriptionSummary,
  useSetRepositoryProgress,
  useSyncRepositories,
} from '../../lib/queries'
import { useRegistrationReturn } from '../../lib/registration'
import { useOnReturn } from '../../lib/return-sync'
import { searchString } from '../../lib/search'
import { useSnapshot } from '../../lib/use-snapshot'

/** GitHub returns from App registration with a one-time code and Rook's state. */
interface RegistrationReturn {
  code?: string
  state?: string
}

export const Route = createFileRoute('/_app/repositories')({
  validateSearch: (s: unknown): RegistrationReturn => ({
    code: searchString(s, 'code')?.slice(0, 100),
    state: searchString(s, 'state')?.slice(0, 100),
  }),
  component: RepositoriesPage,
})

/** GitHub's App settings page for a personal App. Organization Apps live under the org. */
const appSettingsUrl = (slug: string) => `https://github.com/settings/apps/${slug}`

function RepositoriesPage() {
  const [manage, setManage] = useState<'credentials' | 'register'>()
  const status = useQuery(statusQuery)
  const snapshot = useSnapshot()
  const sync = useSyncRepositories()
  const [query, setQuery] = useState('')
  const host = connectedHost(status.data)
  const search = Route.useSearch()
  const navigate = useNavigate()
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
  const needle = query.trim().toLowerCase()
  const shown = needle ? repos.filter((r) => r.fullName.toLowerCase().includes(needle)) : repos

  return (
    <div className="h-full overflow-y-auto">
      <PageHeader
        title="Repositories"
        description="Choose which repositories to review and where to post."
        actions={
          host && (
            <div className="flex flex-wrap gap-2">
              {host.github && (
                <Button
                  variant="outline"
                  size="sm"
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
              <Button
                variant="outline"
                size="sm"
                onClick={() => sync.mutate()}
                disabled={sync.isPending}
              >
                {sync.isPending ? <Spinner /> : <RefreshCwIcon data-icon="inline-start" />}
                Sync from {host.label}
              </Button>
            </div>
          )
        }
      />
      <PageBody>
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
            {snapshot.isPending ? (
              <Skeleton className="h-48 w-full rounded-[13px]" />
            ) : snapshot.isError && !snapshot.data ? (
              <ErrorPanel error={snapshot.error} onRetry={() => void snapshot.refetch()} />
            ) : repos.length === 0 ? (
              <SheetEmpty icon={BookMarkedIcon} title="No repositories yet">
                {host.github
                  ? 'Choose Add repositories to install your GitHub App on the repositories you want reviewed. Rook syncs when you come back.'
                  : 'Grant access to a repository, then sync.'}
              </SheetEmpty>
            ) : (
              <>
                <div className="mb-4 flex items-center justify-between gap-3">
                  <div className="relative w-full max-w-[19.5rem]">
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
                      onChange={(e) => setQuery(e.target.value)}
                      className="h-9 bg-card pl-8"
                    />
                  </div>
                  <p
                    role="status"
                    className="shrink-0 text-[0.82rem] text-muted-foreground tabular-nums"
                  >
                    {needle
                      ? `${shown.length} of ${repos.length} shown`
                      : `${repos.length} connected`}
                  </p>
                </div>
                {shown.length === 0 ? (
                  <p className="rounded-[13px] border border-border bg-card px-6 py-9 text-center text-[0.9rem] text-muted-foreground">
                    No matching repositories.
                  </p>
                ) : (
                  <Sheet aria-label="Repositories">
                    {shown.map((r) => (
                      <RepoRow
                        key={r.id}
                        repo={r}
                        checksDenied={
                          status.data?.host?.checksDenied && host.github
                            ? appSettingsUrl(host.slug)
                            : undefined
                        }
                      />
                    ))}
                  </Sheet>
                )}
              </>
            )}

            <SheetSection title={host.github ? 'GitHub App' : host.label} className="mt-10">
              <SheetCard className="flex flex-wrap items-center gap-3">
                <CircleCheckIcon aria-hidden className="size-4 shrink-0 text-success" />
                <div className="min-w-0 flex-1 basis-44 text-sm">
                  <span>
                    Connected as{' '}
                    <span className="font-medium [overflow-wrap:anywhere]">{host.slug}</span>
                  </span>
                  <p className="mt-0.5 text-xs text-muted-foreground">{host.identity}</p>
                </div>
                {host.github && (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-10 sm:h-9"
                      render={
                        <a
                          href={appSettingsUrl(host.slug)}
                          target="_blank"
                          rel="noreferrer noopener"
                        />
                      }
                    >
                      App settings
                      <ExternalLinkIcon data-icon="inline-end" />
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-10 sm:h-9"
                      onClick={() => setManage('credentials')}
                    >
                      Replace credentials
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-10 sm:h-9"
                      onClick={() => setManage('register')}
                    >
                      Register another App
                    </Button>
                  </div>
                )}
              </SheetCard>
              {host.github && (
                <InstantUpdates slug={host.slug} webhook={status.data?.host?.webhook} />
              )}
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
                    {manage === 'register'
                      ? 'Register another App'
                      : 'Replace GitHub App credentials'}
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
            </SheetSection>
          </>
        )}
      </PageBody>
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
    return 'Pull requests that are already open won’t be reviewed when you turn this on.'
  }
  if (!repo.automaticSince) {
    return 'Reviews new pull requests and ones that were already open.'
  }
  const since = new Date(repo.automaticSince)
  const when = Number.isNaN(since.getTime())
    ? undefined
    : since.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  return `Reviews pull requests opened${when ? ` since ${when}` : ' after this was turned on'}, and each new push. Older ones are skipped.`
}

function RepoRow({ repo, checksDenied }: { repo: Repository; checksDenied?: string }) {
  const patch = usePatchRepository()
  const descriptionPatch = useSetDescriptionSummary()
  const progressPatch = useSetRepositoryProgress()
  const [confirmPost, setConfirmPost] = useState(false)
  const [confirmDescription, setConfirmDescription] = useState(false)
  const [editFilters, setEditFilters] = useState(false)
  const [editBranches, setEditBranches] = useState(false)
  const [editSkip, setEditSkip] = useState(false)

  const mode: Mode = !repo.enabled ? 'manual' : repo.publish ? 'publish' : 'private'
  // Legacy and explicitly comment-only repositories omit descriptionSummary.
  const summary: Summary = repo.summaryDisabled
    ? 'disabled'
    : repo.descriptionSummary === true
      ? 'description'
      : 'comment'
  const choices = progressChoices(repo)
  const progress = progressSummary(choices)
  const filterCount = repo.pathFilters?.length ?? 0
  const filterLabel = filterCount === 1 ? '1 path filter' : `${filterCount} path filters`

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

  return (
    <li className="px-3.5 py-3.5 sm:px-[22px] sm:py-[18px]">
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-3">
        <RowBadge icon={BookMarkedIcon} />
        <div className="min-w-0 flex-1">
          <p className="min-w-0 font-mono text-[0.9rem] leading-snug font-medium [overflow-wrap:anywhere]">
            <Link
              to="/repositories/$repoId/reviews"
              params={{ repoId: repo.id }}
              search={{ term: undefined }}
              title={`View reviews for ${repo.fullName}`}
              className="hover:text-primary hover:underline"
            >
              {repo.fullName}
            </Link>
          </p>
          <div className="mt-0.5 space-y-0.5 text-[0.84rem] leading-snug text-muted-foreground">
            <Link
              to="/repositories/$repoId/reviews"
              params={{ repoId: repo.id }}
              search={{ term: undefined }}
              aria-label={`View reviews for ${repo.fullName}`}
              className="inline-flex items-center gap-1 py-1 text-primary hover:underline"
            >
              View reviews <span aria-hidden>→</span>
            </Link>
            {patch.isError && (
              <p role="alert" className="text-[0.8rem] text-destructive">
                {errorMessage(patch.error)}
              </p>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="outline"
            className="h-10 sm:h-9"
            aria-label={`New review for ${repo.fullName}`}
            render={<Link to="/new" search={{ repo: repo.id }} />}
          >
            New review
          </Button>
        </div>
      </div>
      <div
        role="group"
        aria-label={`Settings for ${repo.fullName}`}
        className="mt-3 grid items-start gap-4 sm:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)_minmax(9rem,0.75fr)] sm:gap-5"
      >
        <div className="min-w-0 space-y-1.5">
          <p className="text-[0.82rem] font-medium">Review mode</p>
          <Select
            items={MODES}
            value={mode}
            onValueChange={(v) => {
              if (v) {
                chooseMode(v)
              }
            }}
            disabled={patch.isPending}
          >
            <SelectTrigger
              aria-label={`Reviews for ${repo.fullName}`}
              className="h-10 w-full sm:h-9"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MODES.map((m) => (
                <SelectItem key={m.value} value={m.value}>
                  {m.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-[0.8rem] leading-snug text-muted-foreground">{modeNote(repo, mode)}</p>
        </div>
        <SelectField
          label="Summary placement"
          value={summary}
          onValueChange={(v) => {
            const next = SUMMARIES.find((s) => s.value === v)
            if (next) {
              chooseSummary(next.value)
            }
          }}
          options={SUMMARIES}
          disabled={descriptionPatch.isPending}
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
        />
        <div className="space-y-1.5">
          <p className="text-[0.82rem] font-medium">Path filters</p>
          <div className="flex min-h-10 items-center gap-3 sm:min-h-9">
            <span className="min-w-0 flex-1 text-[0.84rem] text-muted-foreground">
              {filterCount > 0 ? filterLabel : 'None set'}
            </span>
            <Button
              variant="outline"
              className="h-10 sm:h-9"
              aria-label={`Edit path filters for ${repo.fullName}`}
              onClick={() => setEditFilters(true)}
            >
              Edit
            </Button>
          </div>
        </div>
        <div className="min-w-0 space-y-1.5 sm:col-span-2">
          <p className="text-[0.82rem] font-medium">Target branches</p>
          <div className="flex min-h-10 items-center gap-3 sm:min-h-9">
            <span className="min-w-0 flex-1 text-[0.84rem] text-muted-foreground [overflow-wrap:anywhere]">
              {branchSummary(repo.baseBranches)}
            </span>
            <Button
              variant="outline"
              className="h-10 sm:h-9"
              aria-label={`Edit target branches for ${repo.fullName}`}
              onClick={() => setEditBranches(true)}
            >
              Edit
            </Button>
          </div>
        </div>
        <div className="min-w-0 space-y-1.5 sm:col-span-2">
          <p className="text-[0.82rem] font-medium">Skip pull requests</p>
          <div className="flex min-h-10 items-center gap-3 sm:min-h-9">
            <span className="min-w-0 flex-1 text-[0.84rem] text-muted-foreground">
              {skipSummary(repo)}
            </span>
            <Button
              variant="outline"
              className="h-10 sm:h-9"
              aria-label={`Edit skipped pull requests for ${repo.fullName}`}
              onClick={() => setEditSkip(true)}
            >
              Edit
            </Button>
          </div>
        </div>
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
          <p role="alert" className="text-[0.8rem] text-destructive sm:col-span-full">
            {errorMessage(progressPatch.error)}
          </p>
        )}
      </div>
      <PathFiltersDialog repo={repo} open={editFilters} onOpenChange={setEditFilters} />
      <BaseBranchesDialog repo={repo} open={editBranches} onOpenChange={setEditBranches} />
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
    </li>
  )
}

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
    <SheetCard className="mt-3">
      <section aria-labelledby="instant-updates" className="space-y-3 text-sm">
        <div className="flex flex-wrap items-start gap-3">
          <ZapIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
          <div className="min-w-0 flex-1 basis-56">
            <h3 id="instant-updates" className="font-medium">
              Instant updates
            </h3>
            <p className="mt-0.5 text-[0.84rem] leading-snug text-muted-foreground">
              {webhook
                ? lastLabel
                  ? `Instant updates are working. Last update from GitHub ${lastLabel}.`
                  : 'Waiting for the first update from GitHub. Finish the steps below.'
                : 'Rook checks GitHub every 30 seconds. With instant updates, GitHub tells Rook about pushes and comments right away. Open Rook at the HTTPS address GitHub should use before you turn this on.'}
            </p>
          </div>
          <Button
            size="sm"
            variant={webhook ? 'ghost' : 'outline'}
            className="h-10 sm:h-9"
            disabled={enable.isPending}
            onClick={() => enable.mutate()}
          >
            {enable.isPending && <Spinner />}
            {webhook ? 'Set up again' : 'Turn on instant updates'}
          </Button>
        </div>
        {enable.isError && <FormError>{errorMessage(enable.error)}</FormError>}
        {webhook && !lastLabel && (
          <ol className="m-0 list-decimal space-y-1 pl-5 text-[0.84rem] leading-snug text-muted-foreground">
            <li>
              Open your{' '}
              <a
                className="text-primary hover:underline"
                href={appSettingsUrl(slug)}
                target="_blank"
                rel="noreferrer noopener"
              >
                App settings on GitHub
              </a>
              . Under Webhook, tick Active and save.
            </li>
            <li>
              Under Permissions and events, subscribe to Pull request and Issue comment, then save.
              GitHub may ask for read access to Issues first.
            </li>
            <li>Rook shows the time of the first update here once it arrives.</li>
          </ol>
        )}
        {webhook && (
          <p className="text-[0.8rem] text-muted-foreground [overflow-wrap:anywhere]">
            Webhook address <span className="font-mono text-foreground">{webhook.url}</span>
          </p>
        )}
      </section>
    </SheetCard>
  )
}
