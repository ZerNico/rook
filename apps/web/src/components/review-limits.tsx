import { useId, useState } from 'react'
import type { FormEvent } from 'react'
import { useBlocker } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { LockIcon } from 'lucide-react'
import { ConfirmDialog } from './confirm-dialog'
import { FormError, SubmitButton } from './form'
import { Segmented } from './segmented'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Sheet } from './settings-sheet'
import { Skeleton } from './ui/skeleton'
import { errorMessage } from '../lib/api'
import { settingsQuery, useSaveSettings } from '../lib/queries'
import {
  LIMIT_FIELDS,
  changedFields,
  envName,
  fieldStates,
  formatNumber,
  formatRange,
  savedChoice,
} from '../lib/review-limits'
import type { Drafts, FieldState, LimitChoice, LimitField } from '../lib/review-limits'
import { cn } from '../lib/utils'

/**
 * Per-pass hard limits. Server values are the baseline. What someone chooses or types is kept as a
 * draft per field, so a live refresh (another tab, an operator edit) never overwrites an unsaved
 * change. Automatic (or Default) and Custom are an explicit choice: typing a number never changes
 * what a field means.
 */
export function ReviewLimits() {
  const settings = useQuery(settingsQuery)
  const save = useSaveSettings()
  const [drafts, setDrafts] = useState<Drafts>({})
  const [notice, setNotice] = useState('')

  const states = settings.data ? fieldStates(settings.data, drafts) : []
  const patch = changedFields(states)
  const changed = Object.keys(patch).length
  const dirty = states.some((s) => s.dirty)
  const invalid = states.some((s) => s.error)
  const pending = states.filter((s) => s.dirty).length

  // Leaving the page or this section (or closing the tab) would silently drop the edits.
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
  }

  const edit = (state: FieldState, next: { choice?: LimitChoice; text?: string }) => {
    clearStatus()
    setDrafts((d) => {
      const draft = d[state.key]
      return {
        ...d,
        [state.key]: {
          choice: next.choice ?? draft?.choice ?? state.choice,
          text: next.text ?? draft?.text ?? state.text,
          base: draft?.base ?? state.saved,
        },
      }
    })
  }

  const discard = () => {
    clearStatus()
    setDrafts({})
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!changed || invalid || save.isPending) {
      return
    }
    const sent = drafts
    save.mutate(patch, {
      onSuccess: () => {
        // Keep anything changed while the request was in flight. Drop only what was just saved.
        setDrafts((d) => {
          const rest = { ...d }
          for (const { key } of states) {
            if (key in patch && rest[key] === sent[key]) {
              delete rest[key]
            }
          }
          return rest
        })
        setNotice('Saved.')
      },
    })
  }

  return (
    <form onSubmit={submit} noValidate aria-label="Review limits" className="flex flex-col gap-4">
      <Sheet>
        {LIMIT_FIELDS.map((field) => {
          const state = states.find((s) => s.key === field.key)
          return state ? (
            <LimitRow
              key={field.key}
              field={field}
              state={state}
              busy={save.isPending}
              onChoice={(choice) => edit(state, { choice })}
              onText={(text) => edit(state, { text })}
            />
          ) : null
        })}
      </Sheet>
      <FormError>{save.isError ? errorMessage(save.error) : undefined}</FormError>
      <div
        data-limit-actions=""
        className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2 max-sm:[&>button]:h-10 max-sm:[&>button]:flex-1"
      >
        <p
          role="status"
          className="mr-auto basis-full text-[0.84rem] text-muted-foreground sm:basis-auto"
        >
          {dirty ? (pending === 1 ? '1 unsaved change' : `${pending} unsaved changes`) : notice}
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!dirty || save.isPending}
          onClick={discard}
        >
          Discard changes
        </Button>
        <SubmitButton
          size="sm"
          pending={save.isPending}
          disabled={!changed || invalid || save.isPending}
        >
          Save changes
        </SubmitButton>
      </div>

      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onOpenChange={(open) => {
          if (!open) {
            blocker.reset?.()
          }
        }}
        title="Discard unsaved limits?"
        description="Your changes to the review limits are not saved yet."
        confirmLabel="Discard and leave"
        destructive
        onConfirm={() => blocker.proceed?.()}
      />
    </form>
  )
}

/** What the built-in value does, in words, for a field that is not custom. */
function builtinNote(field: LimitField, state: FieldState): string {
  // The server reports the built-in value only once it is in force.
  const known = savedChoice(state.source) === 'builtin'
  if (field.adaptive) {
    return known
      ? `Sized to each review, up to ${formatNumber(state.saved)} ${field.unit}`
      : 'Sized to each review after you save'
  }
  return known ? `${formatNumber(state.saved)} ${field.unit}` : 'Uses the default after you save'
}

function LimitRow({
  field,
  state,
  busy,
  onChoice,
  onText,
}: {
  field: LimitField
  state: FieldState
  busy: boolean
  onChoice: (choice: LimitChoice) => void
  onText: (text: string) => void
}) {
  const id = useId()
  const noteId = `${id}-n`
  const builtin = field.adaptive ? 'Automatic' : 'Default'
  return (
    <li
      data-limit={field.key}
      className="grid items-start gap-x-6 gap-y-3 px-4 py-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,15.5rem)] sm:px-[22px]"
    >
      <div className="min-w-0">
        <p id={`${id}-l`} className="text-[0.95rem] font-medium">
          {field.label}
        </p>
        <p id={`${id}-h`} className="mt-0.5 text-[0.84rem] leading-snug text-muted-foreground">
          {field.help}
        </p>
      </div>
      <div className="min-w-0 space-y-2">
        {state.locked ? (
          <>
            <div className="flex items-center gap-2.5">
              <Input
                id={id}
                aria-labelledby={`${id}-l`}
                aria-describedby={`${id}-h ${noteId}`}
                value={formatNumber(state.saved)}
                readOnly
                className="h-10 w-36 cursor-default bg-muted text-right text-base text-muted-foreground tabular-nums sm:h-9 sm:text-sm"
              />
              <span className="text-[0.8rem] text-muted-foreground">{field.unit}</span>
            </div>
            <div id={noteId} className="text-[0.8rem] leading-snug text-muted-foreground">
              <p className="flex items-center gap-1.5">
                <LockIcon aria-hidden className="size-3 shrink-0" />
                <span>
                  Set by{' '}
                  {state.source === 'environment' ? (
                    <span className="font-mono [overflow-wrap:anywhere]">{envName(field.key)}</span>
                  ) : (
                    'the instance file'
                  )}
                </span>
              </p>
              <p className="mt-0.5">
                {state.source === 'environment'
                  ? 'Change the environment variable to edit it.'
                  : 'Change the instance file to edit it.'}
              </p>
            </div>
          </>
        ) : (
          <>
            <Segmented
              label={`${field.label} setting`}
              value={state.choice}
              disabled={busy}
              className="w-full"
              options={[
                { value: 'builtin', label: builtin },
                { value: 'custom', label: 'Custom' },
              ]}
              onChange={onChoice}
            />
            {state.choice === 'custom' ? (
              <div>
                <div className="flex items-center gap-2.5">
                  <Input
                    id={id}
                    aria-labelledby={`${id}-l`}
                    aria-describedby={`${id}-h ${noteId}`}
                    value={state.text}
                    onChange={(e) => onText(e.target.value)}
                    inputMode="numeric"
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={state.error ? true : undefined}
                    className={cn(
                      'h-10 w-36 text-right text-base tabular-nums sm:h-9 sm:text-sm',
                      state.dirty && !state.error && 'border-primary/60',
                    )}
                  />
                  <span className="text-[0.8rem] text-muted-foreground">{field.unit}</span>
                </div>
                <div id={noteId} className="mt-1.5 text-[0.8rem] leading-snug">
                  {state.error ? (
                    <p className="text-destructive">{state.error}</p>
                  ) : (
                    <p className="text-muted-foreground">{formatRange(field.key)}</p>
                  )}
                  {state.movedTo !== undefined && !state.error && (
                    <p className="text-warning">
                      Someone saved {formatNumber(state.movedTo)} while you were editing. Your edit
                      is kept.
                    </p>
                  )}
                </div>
              </div>
            ) : (
              <p id={noteId} className="text-[0.84rem] leading-snug text-muted-foreground">
                {builtinNote(field, state)}
              </p>
            )}
          </>
        )}
      </div>
    </li>
  )
}
