import { useId } from 'react'
import type { Repository } from '@rook/core'
import { Switch } from './ui/switch'

/** Absent means on: older repositories keep showing progress once automatic publishing is allowed. */
export function progressChoices(repo: Pick<Repository, 'progressChecks' | 'progressComment'>) {
  return {
    progressChecks: repo.progressChecks !== false,
    progressComment: repo.progressComment !== false,
  }
}

type Choices = ReturnType<typeof progressChoices>

/** One sentence naming exactly what progress will be public under the current choices. */
export function progressSummary({ progressChecks, progressComment }: Choices) {
  if (progressChecks && progressComment) {
    return 'a status check and a progress comment'
  }
  if (progressChecks) {
    return 'a status check'
  }
  if (progressComment) {
    return 'a progress comment'
  }
  return undefined
}

/**
 * Public progress for automatic publishing, editable before posting is turned on. Both switches are
 * always available; they have no effect on private or manual reviews. Saving writes nothing to GitHub.
 */
export function ProgressControls({
  repo,
  publishing,
  pending,
  onChange,
  checksDenied,
}: {
  repo: Repository
  /** App settings link, when GitHub refused a status check for lack of permission. */
  checksDenied?: string
  publishing: boolean
  pending: boolean
  onChange: (next: Choices) => void
}) {
  const id = useId()
  const choices = progressChoices(repo)
  return (
    <div
      role="group"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-hint`}
      className="min-w-0 space-y-1.5 sm:col-span-full"
    >
      <p id={`${id}-title`} className="text-[0.82rem] font-medium">
        Progress on GitHub
      </p>
      <div className="flex flex-wrap items-center gap-x-7">
        <ProgressSwitch
          label="Status check"
          name={repo.fullName}
          checked={choices.progressChecks}
          disabled={pending}
          onCheckedChange={(v) => onChange({ ...choices, progressChecks: v })}
        />
        <ProgressSwitch
          label="Progress comment"
          name={repo.fullName}
          checked={choices.progressComment}
          disabled={pending}
          onCheckedChange={(v) => onChange({ ...choices, progressComment: v })}
        />
      </div>
      <p id={`${id}-hint`} className="max-w-prose text-[0.8rem] leading-snug text-muted-foreground">
        {publishing
          ? 'Rook shows its progress on the pull request while an automatic review runs. Findings are only posted once the review finishes.'
          : 'These apply once you let Rook post automatic reviews.'}{' '}
        The status check needs the Checks permission on your GitHub App. The comment works without
        it.
      </p>
      {checksDenied && choices.progressChecks && (
        <p role="note" className="max-w-prose text-[0.8rem] leading-snug text-warning">
          GitHub didn’t let Rook create a status check. Give the GitHub App the Checks permission
          (Read and write), then approve the change on its installation.{' '}
          <a
            className="font-medium underline underline-offset-2"
            href={`${checksDenied}/permissions`}
            target="_blank"
            rel="noreferrer noopener"
          >
            Open App permissions
          </a>
        </p>
      )}
    </div>
  )
}

function ProgressSwitch({
  label,
  name,
  checked,
  disabled,
  onCheckedChange,
}: {
  label: string
  name: string
  checked: boolean
  disabled: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <label className="flex min-h-10 cursor-pointer items-center gap-2.5 text-[0.84rem] sm:min-h-9">
      <Switch
        aria-label={`${label} for ${name}`}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(v) => onCheckedChange(Boolean(v))}
      />
      <span>{label}</span>
    </label>
  )
}
