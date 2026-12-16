import type { Repository } from '@rook/core'
import { ExternalLinkIcon } from 'lucide-react'
import { FormError } from './form'
import { Connected, StepFooter, StepFrame } from './setup-frame'
import { Button } from './ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { Spinner } from './ui/spinner'
import { errorMessage } from '../lib/api'
import { usePatchRepository } from '../lib/queries'
import { useOnReturn } from '../lib/return-sync'
import { REPOSITORY_CHOICES, repositoryMode } from '../lib/setup'
import type { SetupStep } from '../lib/setup'

export function RepositoriesStep({
  slug,
  github,
  repositories,
  finished,
  focus,
  sync,
  onBack,
  onContinue,
}: {
  slug: string | undefined
  /** The App lives on github.com, so it can be installed from there. */
  github: boolean
  repositories: ReadonlyArray<Repository>
  finished: Record<SetupStep, boolean>
  focus: boolean
  sync: { run: () => void; pending: boolean; error?: string }
  onBack: () => void
  onContinue: () => void
}) {
  // Sync once when the user comes back from installing the App in another tab.
  const syncOnReturn = useOnReturn(() => {
    if (!sync.pending) {
      sync.run()
    }
  })
  const footer = (
    <StepFooter onBack={onBack}>
      {repositories.length > 0 ? (
        <Button className="h-10 px-4 sm:h-9" onClick={onContinue}>
          Continue
        </Button>
      ) : (
        <Button variant="ghost" className="h-10 sm:h-9" onClick={onContinue}>
          Skip
        </Button>
      )}
    </StepFooter>
  )

  if (!slug) {
    return (
      <StepFrame
        step="repositories"
        finished={finished}
        focus={focus}
        title="Choose repositories"
        lead="Connect GitHub first. Rook lists the repositories once the App is installed."
        footer={footer}
      />
    )
  }

  return (
    <StepFrame
      step="repositories"
      finished={finished}
      focus={focus}
      title="Choose repositories"
      footer={footer}
    >
      <Connected>
        Connected as <span className="font-medium">{slug}</span>
      </Connected>
      <p className="text-sm leading-relaxed text-muted-foreground">
        Install the App on the repositories Rook should review. You can change this any time.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {github && (
          <Button
            className="h-10 px-4 sm:h-9"
            onClick={syncOnReturn}
            render={
              <a
                href={`https://github.com/apps/${slug}/installations/new`}
                target="_blank"
                rel="noreferrer noopener"
              />
            }
          >
            Choose on GitHub
            <ExternalLinkIcon data-icon="inline-end" />
          </Button>
        )}
        {sync.pending ? (
          <span role="status" className="flex items-center gap-2 text-[0.84rem]">
            <Spinner />
            Looking for repositories…
          </span>
        ) : (
          <Button variant="ghost" className="h-10 sm:h-9" onClick={sync.run}>
            Check again
          </Button>
        )}
      </div>
      <FormError>{sync.error}</FormError>
      {repositories.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center">
          <p className="text-sm font-medium">No repositories yet</p>
          <p className="mt-1 text-[0.84rem] leading-snug text-muted-foreground">
            Pick them on GitHub. Rook looks again when you come back to this tab.
          </p>
        </div>
      ) : (
        <div>
          <ul aria-label="Repositories" className="m-0 list-none divide-y divide-border p-0">
            {repositories.map((repo) => (
              <RepositoryRow key={repo.id} repo={repo} />
            ))}
          </ul>
          <p className="mt-3 text-[0.82rem] leading-snug text-muted-foreground">
            Rook reviews pull requests opened from now on. Older ones are left alone.
          </p>
        </div>
      )}
    </StepFrame>
  )
}

function RepositoryRow({ repo }: { repo: Repository }) {
  const patch = usePatchRepository()
  const mode = repositoryMode(repo)
  return (
    <li className="py-2.5 first:pt-0">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
        <span className="font-mono text-[0.84rem] [overflow-wrap:anywhere]">{repo.fullName}</span>
        <Select
          items={REPOSITORY_CHOICES}
          value={mode}
          onValueChange={(next) => {
            if (next && next !== mode) {
              patch.mutate({
                id: repo.id,
                enabled: next !== 'manual',
                publish: next === 'publish',
              })
            }
          }}
          disabled={patch.isPending}
        >
          <SelectTrigger
            aria-label={`Reviews for ${repo.fullName}`}
            className="w-[10.5rem] text-[0.84rem] sm:data-[size=default]:h-8"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {REPOSITORY_CHOICES.map((choice) => (
              <SelectItem key={choice.value} value={choice.value}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {patch.isError && (
        <p role="alert" className="mt-1 text-[0.8rem] text-destructive">
          {errorMessage(patch.error)}
        </p>
      )}
    </li>
  )
}
