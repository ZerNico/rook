import { useId } from 'react'
import type { ReactNode } from 'react'
import type { Repository } from '@rook/core'
import { TriangleAlertIcon } from 'lucide-react'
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
  /** GitHub refused a status check for lack of permission. The page explains it once. */
  checksDenied?: boolean
  publishing: boolean
  pending: boolean
  onChange: (next: Choices) => void
}) {
  const id = useId()
  const choices = progressChoices(repo)
  return (
    <div role="group" aria-labelledby={`${id}-title`} aria-describedby={`${id}-hint`}>
      <p id={`${id}-title`} className="text-[0.9rem] font-medium">
        Progress on GitHub
      </p>
      <p id={`${id}-hint`} className="mt-0.5 text-[0.82rem] leading-snug text-muted-foreground">
        {publishing
          ? 'Show progress while an automatic review runs. Findings appear when it finishes.'
          : 'These settings apply when automatic reviews publish to GitHub.'}
      </p>
      <div className="mt-2 flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-8">
        <ProgressSwitch
          label="Status check"
          name={repo.fullName}
          checked={choices.progressChecks}
          disabled={pending}
          onCheckedChange={(v) => onChange({ ...choices, progressChecks: v })}
          note={checksDenied && choices.progressChecks ? 'Permission needed' : undefined}
        />
        <ProgressSwitch
          label="Progress comment"
          name={repo.fullName}
          checked={choices.progressComment}
          disabled={pending}
          onCheckedChange={(v) => onChange({ ...choices, progressComment: v })}
        />
      </div>
    </div>
  )
}

function ProgressSwitch({
  label,
  name,
  checked,
  disabled,
  note,
  onCheckedChange,
}: {
  label: string
  name: string
  checked: boolean
  disabled: boolean
  note?: string
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <label className="flex min-h-11 cursor-pointer flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[0.86rem] sm:min-h-9">
      <Switch
        aria-label={`${label} for ${name}`}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(v) => onCheckedChange(Boolean(v))}
      />
      <span>{label}</span>
      {note && (
        <span className="inline-flex items-center gap-1 text-[0.76rem] font-medium text-warning">
          <TriangleAlertIcon aria-hidden className="size-3.5" />
          {note}
        </span>
      )}
    </label>
  )
}

/**
 * Whether Rook resolves a thread once a later push verifiably fixes it. Only automatic publishing
 * can use it, so it reads as off and can't be changed in other modes. Absent means on.
 */
export function ThreadResolutionControl({
  repo,
  publishing,
  pending,
  onChange,
}: {
  repo: Repository
  publishing: boolean
  pending: boolean
  onChange: (resolveAddressed: boolean) => void
}) {
  const id = useId()
  return (
    <div role="group" aria-labelledby={`${id}-title`} aria-describedby={`${id}-hint`}>
      <p id={`${id}-title`} className="text-[0.9rem] font-medium">
        Addressed findings
      </p>
      <p id={`${id}-hint`} className="mt-0.5 text-[0.82rem] leading-snug text-muted-foreground">
        {publishing
          ? 'When a later push fixes a finding and Rook verifies it in the code, Rook replies with where it checked and resolves the thread. This can matter if branch protection requires resolved conversations.'
          : 'Available when automatic reviews publish to GitHub.'}
      </p>
      <div className="mt-2">
        <ProgressSwitch
          label="Resolve addressed threads"
          name={repo.fullName}
          checked={publishing && repo.resolveAddressed !== false}
          disabled={pending || !publishing}
          onCheckedChange={onChange}
        />
      </div>
    </div>
  )
}

/**
 * Whether Rook answers people in its own review threads. Only automatic publishing can use it,
 * so it reads as off and can't be changed in other modes. Absent means on.
 */
export function ThreadRepliesControl({
  repo,
  slug,
  publishing,
  pending,
  onChange,
  children,
}: {
  repo: Repository
  slug?: string
  publishing: boolean
  pending: boolean
  onChange: (replyInThreads: boolean) => void
  children?: ReactNode
}) {
  const id = useId()
  return (
    <div role="group" aria-labelledby={`${id}-title`} aria-describedby={`${id}-hint`}>
      <p id={`${id}-title`} className="text-[0.9rem] font-medium">
        Replies in review threads
      </p>
      <p id={`${id}-hint`} className="mt-0.5 text-[0.82rem] leading-snug text-muted-foreground">
        {publishing
          ? `When someone with write access replies to one of Rook’s findings, Rook answers in that thread with your model.${slug ? ` In a conversation between people, mention @${slug} to ask Rook.` : ''} Rook doesn’t answer bots or people without write access.`
          : 'Available when automatic reviews publish to GitHub.'}
      </p>
      <div className="mt-2">
        <ProgressSwitch
          label="Reply in review threads"
          name={repo.fullName}
          checked={publishing && repo.replyInThreads !== false}
          disabled={pending || !publishing}
          onCheckedChange={onChange}
        />
      </div>
      {children}
    </div>
  )
}
