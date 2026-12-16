import { useMemo, useState } from 'react'
import { createFileRoute, Link, useCanGoBack, useRouter } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import type { PullRequest } from '@rook/core'
import { LockIcon, ShieldAlertIcon } from 'lucide-react'
import { PullRequestPicker, PullRequestSummary } from '../../components/pull-request-picker'
import type { PriorReview } from '../../components/pull-request-picker'
import { SelectField } from '../../components/select-field'
import { EmptyPanel, ErrorPanel } from '../../components/route-states'
import { FormError, SubmitButton } from '../../components/form'
import { Button } from '../../components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from '../../components/ui/dialog'
import { Skeleton } from '../../components/ui/skeleton'
import { errorMessage } from '../../lib/api'
import { hostOf, shortSha } from '../../lib/format'
import { formatNumber } from '../../lib/review-limits'
import { searchPositiveInt, searchString } from '../../lib/search'
import { pullsQuery, settingsQuery, statusQuery, useStartReview } from '../../lib/queries'
import { useSnapshot } from '../../lib/use-snapshot'
import { AutoContinueField } from '../../components/auto-continue-field'
import { parseTotalTokens } from '../../lib/auto-continue'

interface NewSearch {
  repo?: string
  pr?: number
}

export const Route = createFileRoute('/_app/new')({
  validateSearch: (s: unknown): NewSearch => ({
    repo: searchString(s, 'repo'),
    pr: searchPositiveInt(s, 'pr'),
  }),
  component: NewReview,
})

/**
 * The review picker, shown as a modal over the inbox. Closing (Escape, Cancel, the close button)
 * replaces this entry with `/reviews`, keeping the inbox's `q` and `f`, so Back never reopens it.
 */
function NewReview() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const router = useRouter()
  const canGoBack = useCanGoBack()
  const status = useQuery(statusQuery)
  const snapshot = useSnapshot()
  const start = useStartReview()

  const repos = snapshot.data?.repositories ?? []
  const providers = snapshot.data?.providers ?? []
  const repo = repos.find((r) => r.id === search.repo) ?? repos[0]

  const [providerId, setProviderId] = useState<string | undefined>()
  const provider = providers.find((p) => p.id === providerId) ?? providers[0]

  const [filter, setFilter] = useState('')
  const [hideDrafts, setHideDrafts] = useState(true)
  // The list folds to the chosen pull request; Change reopens it.
  const [choosing, setChoosing] = useState(false)
  const [trustedTarget, setTrustedTarget] = useState<string>()
  // Authorising extra spend belongs to this exact target, like fork consent: choosing another
  // pull request or provider drops it, and nothing here is kept in the URL or in storage.
  const [budget, setBudget] = useState<{ target: string; text: string }>()
  const limits = useQuery(settingsQuery)

  const pulls = useQuery(pullsQuery(repo?.id))
  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    return (pulls.data ?? []).filter(
      (p) =>
        (!hideDrafts || !p.draft) &&
        (!needle || `${p.number} ${p.title} ${p.author} ${p.head}`.toLowerCase().includes(needle)),
    )
  }, [pulls.data, filter, hideDrafts])
  const selected = pulls.isError ? undefined : shown.find((p) => p.number === search.pr)
  // Refetches may replace the head or provider while the operator is choosing a PR.
  const target = JSON.stringify([
    repo?.id,
    selected?.number,
    selected?.headSha,
    provider?.id,
    provider?.baseUrl,
    provider?.model,
  ])

  const setSearch = (patch: NewSearch) =>
    void navigate({ to: '.', search: (prev) => ({ ...prev, ...patch }), replace: true })
  // Return to where the dialog was opened from, such as Repositories. A direct link has no
  // earlier page in Rook, so it falls back to the inbox.
  const close = () => {
    if (canGoBack) {
      router.history.back()
    } else {
      void navigate({ to: '/reviews', search: (prev) => ({ q: prev.q, f: prev.f }), replace: true })
    }
  }

  const frame = (children: React.ReactNode, footer?: React.ReactNode, note?: React.ReactNode) => (
    <Dialog open onOpenChange={(open) => !open && !start.isPending && close()}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[33rem]">
        <div className="shrink-0 space-y-1.5 px-5 pt-5 pr-14 pb-3">
          <DialogTitle className="text-xl leading-tight font-semibold tracking-[-0.02em]">
            New review
          </DialogTitle>
          {note}
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 pt-1 pb-5">
          {children}
        </div>
        {footer}
      </DialogContent>
    </Dialog>
  )

  if (snapshot.isPending || status.isPending) {
    return frame(
      <div className="space-y-3" role="status" aria-label="Loading">
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-9 w-full" />
      </div>,
    )
  }
  if (snapshot.isError && !snapshot.data) {
    return frame(<ErrorPanel error={snapshot.error} onRetry={() => void snapshot.refetch()} />)
  }
  if (status.isError && !status.data) {
    return frame(<ErrorPanel error={status.error} onRetry={() => void status.refetch()} />)
  }

  const blocker = !(status.data?.host ?? status.data?.github)
    ? {
        text: 'Connect a GitHub App to see open pull requests.',
        to: '/repositories' as const,
        cta: 'Connect GitHub',
      }
    : repos.length === 0
      ? {
          text: 'No repositories yet. Sync the ones your App can access.',
          to: '/repositories' as const,
          cta: 'Sync repositories',
        }
      : providers.length === 0
        ? {
            text: 'Add an endpoint and model to review with.',
            to: '/providers' as const,
            cta: 'Add provider',
          }
        : undefined
  if (blocker) {
    return frame(
      <EmptyPanel
        title="Set up reviews"
        action={<Button render={<Link to={blocker.to} search={{}} />}>{blocker.cta}</Button>}
      >
        {blocker.text}
      </EmptyPanel>,
    )
  }

  const priorFor = (p: PullRequest): PriorReview | undefined => {
    const mine = (snapshot.data?.reviews ?? []).filter(
      (r) =>
        (r.repositoryId ? r.repositoryId === repo?.id : r.repo === repo?.fullName) &&
        r.pr.number === p.number,
    )
    const same = mine.find((r) => r.pr.headSha === p.headSha)
    if (same) {
      return { review: same, current: true }
    }
    const latest = mine.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
    return latest && { review: latest, current: false }
  }

  const host = provider ? hostOf(provider.baseUrl) : 'the provider'
  const needsTrust = Boolean(selected?.fork)
  const autoOn = budget?.target === target
  const budgetText = autoOn ? budget.text : ''
  const parsed = autoOn ? parseTotalTokens(budgetText) : undefined
  const totalTokens = parsed && 'value' in parsed ? parsed.value : undefined
  const canStart = Boolean(
    repo &&
    provider &&
    selected &&
    (!needsTrust || trustedTarget === target) &&
    (!autoOn || totalTokens !== undefined),
  )

  const submit = () => {
    if (!repo || !provider || !selected || !canStart) {
      return
    }
    start.mutate(
      {
        repositoryId: repo.id,
        number: selected.number,
        providerId: provider.id,
        headSha: selected.headSha,
        ...(autoOn && totalTokens !== undefined ? { maxTotalTokens: totalTokens } : null),
      },
      {
        onSuccess: (review) =>
          void navigate({
            to: '/reviews/$id',
            params: { id: review.id },
            search: {},
            replace: true,
          }),
      },
    )
  }

  return frame(
    <>
      <SelectField
        label="Repository"
        value={repo?.id}
        onValueChange={(id) => {
          setTrustedTarget(undefined)
          setFilter('')
          setChoosing(false)
          setSearch({ repo: id, pr: undefined })
        }}
        options={repos.map((r) => ({ value: r.id, label: r.fullName }))}
      />
      <div role="group" aria-labelledby="new-pr-label" className="space-y-1.5">
        <p id="new-pr-label" className="text-[0.82rem] font-medium">
          Pull request
        </p>
        {selected && !choosing ? (
          <PullRequestSummary
            pull={selected}
            prior={priorFor(selected)}
            fetching={pulls.isFetching}
            onChange={() => setChoosing(true)}
            onRefresh={() => void pulls.refetch()}
          />
        ) : (
          <PullRequestPicker
            pulls={pulls.data}
            shown={shown}
            error={pulls.isError ? pulls.error : undefined}
            fetching={pulls.isFetching}
            filter={filter}
            onFilterChange={setFilter}
            hideDrafts={hideDrafts}
            onHideDraftsChange={setHideDrafts}
            selected={selected?.number}
            onSelect={(number) => {
              // Consent belongs to one exact target; picking the same pull request keeps it.
              if (number !== selected?.number) {
                setTrustedTarget(undefined)
                setSearch({ pr: number })
              }
              setChoosing(false)
            }}
            onRefresh={() => void pulls.refetch()}
            priorFor={priorFor}
          />
        )}
      </div>
      <SelectField
        label="Model"
        value={provider?.id}
        onValueChange={(id) => {
          setTrustedTarget(undefined)
          setProviderId(id)
        }}
        options={providers.map((p) => ({ value: p.id, label: `${p.name} · ${p.model}` }))}
      />
      <div className="border-t border-border pt-3">
        <AutoContinueField
          enabled={autoOn}
          onEnabledChange={(on) => setBudget(on ? { target, text: '' } : undefined)}
          text={budgetText}
          onTextChange={(text) => setBudget({ target, text })}
          parsed={parsed}
          perPass={limits.data?.maxTokens.value}
          perPassState={limits.isPending ? 'loading' : limits.data ? 'ready' : 'unavailable'}
          host={host}
        />
      </div>
    </>,
    <DialogFooter className="m-0 shrink-0 flex-col items-stretch gap-3 rounded-none px-5 py-3.5 sm:flex-col sm:justify-end">
      {needsTrust && (
        <label className="flex items-start gap-2 text-[0.82rem] leading-snug">
          <input
            type="checkbox"
            checked={trustedTarget === target}
            onChange={(e) => setTrustedTarget(e.target.checked ? target : undefined)}
            className="mt-0.5 size-5 shrink-0 accent-[var(--primary)] sm:size-4"
          />
          <span>
            <ShieldAlertIcon aria-hidden className="mr-1 inline size-3.5 text-warning" />
            Allow sending code from this fork at{' '}
            <span className="font-mono">{selected ? shortSha(selected.headSha) : ''}</span> to{' '}
            <span className="font-mono">{host}</span>.
          </span>
        </label>
      )}
      <FormError>{start.isError ? errorMessage(start.error) : undefined}</FormError>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="min-w-0 basis-full truncate text-[0.82rem] text-muted-foreground sm:basis-0 sm:flex-1">
          {selected ? (
            <>
              <span className="font-mono">
                {repo?.fullName}#{selected.number}
              </span>{' '}
              at <span className="font-mono">{shortSha(selected.headSha)}</span>
              {autoOn && totalTokens !== undefined && (
                <> · up to {formatNumber(totalTokens)} tokens</>
              )}
            </>
          ) : (
            'Select a pull request'
          )}
        </p>
        <div className="ml-auto flex items-center gap-2">
          <Button
            variant="ghost"
            className="h-10 px-3 sm:h-9"
            onClick={close}
            disabled={start.isPending}
          >
            Cancel
          </Button>
          <SubmitButton
            type="button"
            className="h-10 gap-2 px-4 text-[0.92rem] sm:h-9"
            pending={start.isPending}
            disabled={!canStart}
            onClick={submit}
          >
            {!start.isPending && <LockIcon aria-hidden />}
            Start review
          </SubmitButton>
        </div>
      </div>
    </DialogFooter>,
    <DialogDescription className="flex items-start gap-2 text-[0.82rem] leading-snug text-muted-foreground">
      <LockIcon aria-hidden className="mt-[2px] size-3.5 shrink-0" />
      <span>
        <strong className="font-medium text-foreground">Private review.</strong> Nothing is posted
        to GitHub. Selected code goes to <span className="font-mono text-foreground">{host}</span>.
      </span>
    </DialogDescription>,
  )
}
