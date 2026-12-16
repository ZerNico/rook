import { useCallback, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { DoneStep } from './setup-done'
import { GithubStep } from './setup-github'
import { ModelStep } from './setup-model'
import { RepositoriesStep } from './setup-repositories'
import { ErrorPanel } from './route-states'
import { Skeleton } from './ui/skeleton'
import { errorMessage } from '../lib/api'
import { connectedHost } from '../lib/code-host'
import { repositoryDefaultsQuery, statusQuery, useSyncRepositories } from '../lib/queries'
import { useRegistrationReturn } from '../lib/registration'
import { finishedSteps, nextStep, previousStep, resumeStep, setupSummary } from '../lib/setup'
import type { SetupStep } from '../lib/setup'
import { useSnapshot } from '../lib/use-snapshot'

export interface WelcomeSearch {
  step?: SetupStep
  /** GitHub's App manifest return. */
  code?: string
  state?: string
}

/**
 * The first-run wizard. The address can name a step; without one it resumes at the first step
 * the server doesn't consider finished, so a reload or a second tab lands in the right place.
 */
export function SetupWizard({ search }: { search: WelcomeSearch }) {
  const navigate = useNavigate()
  const status = useQuery(statusQuery)
  const snapshot = useSnapshot()
  const defaults = useQuery(repositoryDefaultsQuery)
  const sync = useSyncRepositories()

  const host = connectedHost(status.data)
  const repositories = snapshot.data?.repositories ?? []
  const providers = snapshot.data?.providers ?? []
  const facts = {
    connected: Boolean(host),
    repositories: repositories.length,
    providers: providers.length,
  }
  const finished = finishedSteps(facts)
  const step = search.step ?? resumeStep(facts)

  // Headings take focus after moving between steps, never on the first paint.
  const [moved, setMoved] = useState(false)
  const go = useCallback(
    (next: SetupStep, replace = false) => {
      setMoved(true)
      void navigate({ to: '/welcome', search: { step: next }, replace })
    },
    [navigate],
  )
  const returning = useRegistrationReturn(
    search,
    useCallback(() => go('github', true), [go]),
    useCallback(() => {
      sync.mutate()
      go('repositories', true)
    }, [go, sync]),
  )

  const loading = status.isPending || snapshot.isPending

  let body
  if (loading) {
    body = <Skeleton className="h-[28rem] w-full rounded-[13px]" />
  } else if (status.isError && !status.data) {
    body = <ErrorPanel error={status.error} onRetry={() => void status.refetch()} />
  } else if (snapshot.isError && !snapshot.data) {
    body = <ErrorPanel error={snapshot.error} onRetry={() => void snapshot.refetch()} />
  } else {
    const focus = moved
    const back = () => go(previousStep(step) ?? 'github')
    const forward = () => go(nextStep(step))
    switch (step) {
      case 'github':
        body = (
          <GithubStep
            key={step}
            slug={host?.slug}
            finished={finished}
            focus={focus}
            returning={returning}
            onContinue={forward}
          />
        )
        break
      case 'repositories':
        body = (
          <RepositoriesStep
            key={step}
            slug={host?.slug}
            github={Boolean(host?.github)}
            repositories={repositories}
            finished={finished}
            focus={focus}
            sync={{
              run: () => sync.mutate(),
              pending: sync.isPending,
              error: sync.isError ? errorMessage(sync.error) : undefined,
            }}
            onBack={back}
            onContinue={forward}
          />
        )
        break
      case 'model':
        body = (
          <ModelStep
            key={step}
            provider={providers[0]}
            finished={finished}
            focus={focus}
            onBack={back}
            onContinue={forward}
          />
        )
        break
      case 'done':
        body = (
          <DoneStep
            key={step}
            summary={setupSummary({
              status: status.data,
              slug: host?.slug,
              repositories,
              providers,
              defaults: defaults.data,
            })}
            finished={finished}
            focus={focus}
            onBack={back}
            onOpen={(target) => go(target)}
          />
        )
        break
    }
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-[38rem] px-4 py-6 sm:px-6 sm:py-12">{body}</div>
    </div>
  )
}
