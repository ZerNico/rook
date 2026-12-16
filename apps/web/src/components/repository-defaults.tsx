import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { RepositoryDefaults as Defaults } from '@rook/core'
import { GitPullRequestIcon } from 'lucide-react'
import { ConfirmDialog } from './confirm-dialog'
import { ErrorPanel } from './route-states'
import { MODES, SUMMARIES, SUMMARY_NOTES } from './repository-options'
import type { Mode } from './repository-options'
import { SelectField } from './select-field'
import { SheetCard } from './settings-sheet'
import { Skeleton } from './ui/skeleton'
import { errorMessage } from '../lib/api'
import { repositoryDefaultsQuery, useSaveRepositoryDefaults } from '../lib/queries'

const MODE_NOTES: Record<Mode, string> = {
  manual: 'Rook reviews only when you start a review.',
  private:
    'Rook reviews pull requests opened after it finds the repository and keeps the results here.',
  publish:
    'Rook reviews pull requests opened after it finds the repository and posts the results on GitHub.',
}

/** Settings given to a repository the first time a sync finds it. Existing ones keep theirs. */
export function RepositoryDefaults({ bare = false }: { bare?: boolean } = {}) {
  const query = useQuery(repositoryDefaultsQuery)
  const save = useSaveRepositoryDefaults()
  const [confirmPublish, setConfirmPublish] = useState(false)

  if (query.isPending) {
    return <Skeleton className="h-36 w-full rounded-[13px]" />
  }
  if (query.isError) {
    return <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />
  }
  const current = query.data
  const apply = (next: Defaults, onSuccess?: () => void) => {
    save.mutate(next, { onSuccess })
  }
  const chooseMode = (value: string) => {
    const mode = MODES.find((m) => m.value === value)?.value
    if (!mode || mode === current.mode) {
      return
    }
    save.reset()
    if (mode === 'publish') {
      setConfirmPublish(true)
    } else {
      apply({ ...current, mode })
    }
  }
  const chooseSummary = (value: string) => {
    const summary = SUMMARIES.find((s) => s.value === value)?.value
    if (summary && summary !== current.summary) {
      save.reset()
      apply({ ...current, summary })
    }
  }

  const Frame = bare ? 'div' : SheetCard
  return (
    <Frame>
      <div className="grid gap-5 sm:grid-cols-2">
        <SelectField
          label="Review mode"
          value={current.mode}
          options={MODES}
          onValueChange={chooseMode}
          disabled={save.isPending}
          hint={
            <>
              {MODE_NOTES[current.mode]}
              {current.mode === 'publish' && (
                <span className="mt-1 flex items-start gap-1.5">
                  <GitPullRequestIcon aria-hidden className="mt-px size-3.5 shrink-0" />
                  <span>Posting needs write access to pull requests on your GitHub App.</span>
                </span>
              )}
            </>
          }
        />
        <SelectField
          label="Summary placement"
          value={current.summary}
          options={SUMMARIES}
          onValueChange={chooseSummary}
          disabled={save.isPending}
          hint={SUMMARY_NOTES[current.summary]}
        />
      </div>
      {save.isError && !confirmPublish && (
        <p role="alert" className="mt-3 text-[0.84rem] text-destructive">
          {errorMessage(save.error)}
        </p>
      )}
      <ConfirmDialog
        open={confirmPublish}
        onOpenChange={setConfirmPublish}
        title="Post on new repositories?"
        confirmLabel="Allow posting"
        pending={save.isPending}
        error={save.isError ? errorMessage(save.error) : undefined}
        description="When Rook finds a repository from now on, it will review new pull requests there and post the results on GitHub without asking first."
        onConfirm={() => apply({ ...current, mode: 'publish' }, () => setConfirmPublish(false))}
      >
        <ul className="list-disc space-y-1 pl-5 text-[0.84rem] leading-snug text-muted-foreground">
          <li>Repositories you already have keep their settings.</li>
          <li>You can change each repository later on the Repositories page.</li>
          <li>Your GitHub App needs write access to pull requests.</li>
        </ul>
      </ConfirmDialog>
    </Frame>
  )
}
