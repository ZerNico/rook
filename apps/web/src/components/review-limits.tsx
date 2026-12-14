import { useId, useState } from 'react'
import type { FormEvent } from 'react'
import { useBlocker } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { LockIcon, RotateCcwIcon } from 'lucide-react'
import { ConfirmDialog } from './confirm-dialog'
import { FormError, SubmitButton } from './form'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Sheet } from './settings-sheet'
import { Skeleton } from './ui/skeleton'
import { Spinner } from './ui/spinner'
import { errorMessage } from '../lib/api'
import { settingsQuery, useSaveSettings } from '../lib/queries'
import {
  LIMIT_FIELDS,
  changedFields,
  envName,
  fieldStates,
  formatNumber,
  formatRange,
  limitMode,
} from '../lib/review-limits'
import type { Drafts, FieldState, LimitField, LimitKey } from '../lib/review-limits'
import { cn } from '../lib/utils'

/**
 * Per-review hard limits. Server values are the baseline; what someone types is kept as a draft per
 * field, so a live refresh (another tab, an operator edit) never overwrites an unsaved change.
 * Restoring a default is its own request for one field and leaves every other draft alone.
 */
export function ReviewLimits() {
  const settings = useQuery(settingsQuery)
  const save = useSaveSettings()
  const restore = useSaveSettings()
  const [drafts, setDrafts] = useState<Drafts>({})
  const [notice, setNotice] = useState('')

  const states = settings.data ? fieldStates(settings.data, drafts) : []
  const patch = changedFields(states)
  const changed = Object.keys(patch).length
  const dirty = states.some((s) => s.dirty)
  const invalid = states.some((s) => s.error)
  const busy = save.isPending || restore.isPending
  const restoring = restore.isPending ? Object.keys(restore.variables ?? {})[0] : undefined

  // Leaving the page (or closing the tab) would silently drop the edits.
  const blocker = useBlocker({
    shouldBlockFn: () => dirty,
    enableBeforeUnload: () => dirty,
    withResolver: true,
  })

  if (settings.isPending) {
    return <Skeleton className="h-64 w-full rounded-[13px]" />
  }
  if (!settings.data) {
    return (
      <div className="space-y-2">
        <FormError>{errorMessage(settings.error)}</FormError>
        <Button variant="outline" size="sm" onClick={() => void settings.refetch()}>
          Try again
        </Button>
      </div>
    )
  }

  const clearStatus = () => {
    setNotice('')
    save.reset()
    restore.reset()
  }

  const edit = (state: FieldState, text: string) => {
    clearStatus()
    setDrafts((d) => ({ ...d, [state.key]: { text, base: d[state.key]?.base ?? state.saved } }))
  }

  const discard = () => {
    clearStatus()
    setDrafts({})
  }

  const restoreDefault = (field: LimitField) => {
    if (busy) {
      return
    }
    clearStatus()
    // Clears only this database value. Edits to other fields stay as typed.
    restore.mutate(
      { [field.key]: null },
      {
        onSuccess: () => {
          setDrafts((d) => {
            const rest = { ...d }
            delete rest[field.key]
            return rest
          })
          setNotice(`${field.label} restored to default.`)
        },
      },
    )
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!changed || invalid || busy) {
      return
    }
    const sent = patch
    save.mutate(sent, {
      onSuccess: () => {
        // Keep anything typed while the request was in flight; drop only what was just saved.
        setDrafts((d) => {
          const rest = { ...d }
          for (const state of states) {
            if (state.next !== undefined && d[state.key]?.text === state.text) {
              delete rest[state.key]
            }
          }
          return rest
        })
        setNotice('Saved.')
      },
    })
  }

  const failure = save.isError ? save.error : restore.isError ? restore.error : undefined

  return (
    <form onSubmit={submit} noValidate aria-label="Review limits" className="flex flex-col gap-4">
      <p className="text-[0.86rem] leading-snug text-muted-foreground">
        Auto-sized limits grow with the size of the review, up to the ceiling shown. If you save
        your own value, Rook uses it as a fixed limit instead.
      </p>
      <Sheet>
        {LIMIT_FIELDS.map((field) => {
          const state = states.find((s) => s.key === field.key)
          return state ? (
            <LimitRow
              key={field.key}
              field={field}
              state={state}
              busy={busy}
              restoring={restoring === field.key}
              onChange={(text) => edit(state, text)}
              onRestore={() => restoreDefault(field)}
            />
          ) : null
        })}
      </Sheet>
      <FormError>{failure ? errorMessage(failure) : undefined}</FormError>
      <div data-limit-actions="" className="flex flex-wrap items-center gap-2">
        <SubmitButton
          className="h-10 sm:h-9"
          size="sm"
          pending={save.isPending}
          disabled={!changed || invalid || busy}
        >
          {changed > 1 ? `Save ${changed} changes` : 'Save changes'}
        </SubmitButton>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-10 sm:h-9"
          disabled={!dirty || busy}
          onClick={discard}
        >
          Reset to saved
        </Button>
        <p role="status" className="text-[0.8rem] text-muted-foreground">
          {dirty ? 'Unsaved changes.' : notice}
        </p>
      </div>

      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onOpenChange={(open) => {
          if (!open) {
            blocker.reset?.()
          }
        }}
        title="Discard unsaved limits?"
        description="Your edits to the review limits have not been saved."
        confirmLabel="Discard and leave"
        destructive
        onConfirm={() => blocker.proceed?.()}
      />
    </form>
  )
}

function modeLabel(state: FieldState, field: LimitField): string {
  switch (limitMode(field, state.source)) {
    case 'operator':
      return state.source === 'environment'
        ? `Set by ${envName(field.key)}`
        : 'Set by the instance file'
    case 'fixed':
      return 'Fixed'
    case 'auto':
      return state.dirty ? 'Will use a fixed limit' : 'Auto-sized ceiling'
    default:
      return 'Default'
  }
}

function LimitRow({
  field,
  state,
  busy,
  restoring,
  onChange,
  onRestore,
}: {
  field: LimitField
  state: FieldState
  busy: boolean
  restoring: boolean
  onChange: (text: string) => void
  onRestore: () => void
}) {
  const id = useId()
  const noteId = `${id}-n`
  const mode = limitMode(field, state.source)
  return (
    <li className="grid items-center gap-x-6 gap-y-2.5 px-4 py-4 sm:grid-cols-[minmax(0,1fr)_14.5rem] sm:px-[22px]">
      <div className="min-w-0">
        <label htmlFor={id} className="block text-[0.95rem] font-medium">
          {field.label}
        </label>
        <p id={`${id}-h`} className="mt-0.5 text-[0.84rem] leading-snug text-muted-foreground">
          {field.help}
        </p>
      </div>
      <div className="min-w-0 text-left">
        <div className="flex items-center gap-2.5">
          <Input
            id={id}
            value={state.text}
            onChange={(e) => onChange(e.target.value)}
            readOnly={state.locked}
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={state.error ? true : undefined}
            aria-describedby={`${id}-h ${noteId}`}
            className={cn(
              'h-10 w-32 text-right text-base tabular-nums sm:h-9 sm:text-sm',
              state.locked && 'cursor-default bg-muted text-muted-foreground',
              state.dirty && !state.error && 'border-primary/60',
            )}
          />
          <span className="w-14 shrink-0 text-left text-[0.78rem] text-muted-foreground">
            {field.unit}
          </span>
        </div>
        <div id={noteId} className="mt-1.5 text-[0.78rem] leading-snug text-muted-foreground">
          {state.error ? (
            <p className="text-destructive">{state.error}</p>
          ) : (
            <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
              {mode === 'operator' && <LockIcon aria-hidden className="size-3" />}
              <span className={cn(state.source === 'environment' && 'font-mono')}>
                {modeLabel(state, field)}
              </span>
              <span aria-hidden>·</span>
              <span>{formatRange(field.key)}</span>
            </p>
          )}
          {mode === 'operator' && (
            <p>
              {state.source === 'environment'
                ? 'To change it, edit the environment variable.'
                : 'To change it, edit the instance file.'}
            </p>
          )}
          {state.movedTo !== undefined && !state.error && (
            <p className="text-warning">
              The saved value changed to {formatNumber(state.movedTo)} while you were editing. Your
              edit is kept.
            </p>
          )}
          {mode === 'fixed' && (
            <RestoreButton
              field={field.key}
              label={field.label}
              disabled={busy}
              pending={restoring}
              onClick={onRestore}
            />
          )}
        </div>
      </div>
    </li>
  )
}

function RestoreButton({
  field,
  label,
  disabled,
  pending,
  onClick,
}: {
  field: LimitKey
  label: string
  disabled: boolean
  pending: boolean
  onClick: () => void
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className="mt-1 -mr-1.5"
      data-field={field}
      aria-label={`Restore default for ${label}`}
      disabled={disabled}
      onClick={onClick}
    >
      {pending ? <Spinner /> : <RotateCcwIcon data-icon="inline-start" aria-hidden />}
      Restore default
    </Button>
  )
}
