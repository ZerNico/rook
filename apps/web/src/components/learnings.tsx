import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent, ReactNode, RefObject } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  MAX_LEARNING_TEXT,
  learningPathError,
  learningTextError,
  normalizeLearningText,
} from '@rook/core'
import type { Learning, Repository } from '@rook/core'
import {
  ArrowLeftIcon,
  CircleCheckIcon,
  CirclePauseIcon,
  ClockIcon,
  ExternalLinkIcon,
  Trash2Icon,
} from 'lucide-react'
import { ConfirmDialog } from './confirm-dialog'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { Skeleton } from './ui/skeleton'
import { Spinner } from './ui/spinner'
import { Switch } from './ui/switch'
import { Textarea } from './ui/textarea'
import { errorMessage } from '../lib/api'
import { formatCount, plural } from '../lib/format'
import {
  learningsQuery,
  useDeleteLearning,
  useSetApproveLearnings,
  useUpdateLearning,
} from '../lib/queries'
import { cn } from '../lib/utils'

export type LearningFilter = 'all' | 'pending' | 'active' | 'disabled'

const STATE_LABEL: Record<Learning['state'], string> = {
  pending: 'Pending approval',
  active: 'Active',
  disabled: 'Disabled',
}

/** The short line beside the Learnings field: what there is, pending first. */
export function learningsSummary(items: ReadonlyArray<Learning> | undefined): string {
  if (!items) {
    return 'Loading…'
  }
  const count = (state: Learning['state']) => items.filter((l) => l.state === state).length
  const parts = [
    count('pending') && `${count('pending')} pending`,
    count('active') && `${count('active')} active`,
  ].filter(Boolean)
  if (parts.length) {
    return parts.join(' · ')
  }
  return count('disabled') ? `${count('disabled')} disabled` : 'None yet'
}

const dateOf = (iso: string) => {
  const t = Date.parse(iso)
  return Number.isNaN(t)
    ? ''
    : new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function StateLabel({ state }: { state: Learning['state'] }) {
  const Icon =
    state === 'pending' ? ClockIcon : state === 'active' ? CircleCheckIcon : CirclePauseIcon
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 text-[0.82rem] font-semibold',
        state === 'pending' && 'text-warning',
        state === 'active' && 'text-success',
        state === 'disabled' && 'text-muted-foreground',
      )}
    >
      <Icon aria-hidden className="size-[15px]" />
      {STATE_LABEL[state]}
    </span>
  )
}

function Meta({ learning, editing }: { learning: Learning; editing: boolean }) {
  return (
    <p className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[0.8rem] text-muted-foreground [overflow-wrap:anywhere]">
      {!editing &&
        (learning.path === null ? (
          <span>Whole repository</span>
        ) : (
          <code className="rounded-[5px] bg-muted px-1.5 py-0.5 font-mono text-[0.78rem] text-foreground">
            {learning.path}
          </code>
        ))}
      {learning.source.url ? (
        <a
          href={learning.source.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-6 items-center gap-1 rounded-sm font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        >
          PR #{learning.source.number}
          <ExternalLinkIcon aria-hidden className="size-3" />
          <span className="sr-only">(opens the thread on GitHub)</span>
        </a>
      ) : (
        <span>PR #{learning.source.number}</span>
      )}
      <span>
        {learning.author} · {dateOf(learning.createdAt)}
      </span>
      {learning.state === 'active' && (
        <span>
          {learning.reviews === 0
            ? 'Not used yet'
            : `Included in ${plural(learning.reviews, 'review')}`}
        </span>
      )}
    </p>
  )
}

type Scope = 'files' | 'repository'

/** One inline editor at a time, inside the same card. Never saves on blur or Enter. */
function Editor({
  learning,
  pending,
  error,
  onSave,
  onCancel,
  onDelete,
}: {
  learning: Learning
  pending: boolean
  error?: string
  onSave: (next: { text: string; path: string | null; state: Learning['state'] }) => void
  onCancel: (dirty: boolean) => void
  onDelete: () => void
}) {
  const ids = useId()
  const [text, setText] = useState(learning.text)
  const [scope, setScope] = useState<Scope>(learning.path === null ? 'repository' : 'files')
  const [path, setPath] = useState(learning.path ?? '')
  const [problem, setProblem] = useState<{ field: 'text' | 'path'; message: string }>()
  const textRef = useRef<HTMLTextAreaElement>(null)
  const pathRef = useRef<HTMLInputElement>(null)
  const waiting = learning.state === 'pending'
  const dirty = text !== learning.text || (scope === 'repository' ? null : path) !== learning.path

  useEffect(() => {
    textRef.current?.focus()
  }, [])

  const submit = (state: Learning['state']) => {
    const textError = learningTextError(text)
    if (textError) {
      setProblem({ field: 'text', message: textError })
      textRef.current?.focus()
      return
    }
    const target = scope === 'repository' ? null : path.trim()
    const pathError = target === null ? undefined : learningPathError(target)
    if (pathError) {
      setProblem({ field: 'path', message: pathError })
      pathRef.current?.focus()
      return
    }
    setProblem(undefined)
    onSave({ text: normalizeLearningText(text), path: target, state })
  }

  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    submit(waiting ? 'active' : learning.state)
  }

  const onKeyDown = (e: KeyboardEvent) => {
    // A select popup closes itself first. Escape here cancels the editor.
    if (
      e.key === 'Escape' &&
      !e.defaultPrevented &&
      !document.activeElement?.closest('[role="listbox"], [role="option"], [aria-expanded="true"]')
    ) {
      e.preventDefault()
      onCancel(dirty)
    }
  }

  const length = Array.from(text).length
  return (
    <form
      noValidate
      onSubmit={onSubmit}
      onKeyDown={onKeyDown}
      aria-label={`Edit learning from PR ${learning.source.number}`}
      className="mt-3.5 grid gap-2.5"
    >
      <div className="flex items-baseline justify-between gap-3">
        <label htmlFor={`${ids}-text`} className="text-[0.86rem] font-medium">
          Guidance
        </label>
        <span
          id={`${ids}-count`}
          className={cn(
            'text-[0.78rem] text-muted-foreground tabular-nums',
            length > MAX_LEARNING_TEXT && 'text-destructive',
          )}
        >
          {length} / {MAX_LEARNING_TEXT}
        </span>
      </div>
      <Textarea
        id={`${ids}-text`}
        ref={textRef}
        value={text}
        rows={3}
        aria-describedby={`${ids}-count ${problem?.field === 'text' ? `${ids}-error` : ''}`}
        aria-invalid={problem?.field === 'text' || undefined}
        onChange={(e) => setText(e.target.value)}
        className="min-h-20 bg-card text-[0.9rem] leading-relaxed"
      />
      <span id={`${ids}-scope`} className="text-[0.86rem] font-medium">
        Scope
      </span>
      <Select
        items={[
          { value: 'files', label: 'Matching files' },
          { value: 'repository', label: 'Whole repository' },
        ]}
        value={scope}
        onValueChange={(v) => setScope(v === 'repository' ? 'repository' : 'files')}
      >
        <SelectTrigger aria-labelledby={`${ids}-scope`} className="h-11 w-full sm:h-9 sm:w-56">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="files">Matching files</SelectItem>
          <SelectItem value="repository">Whole repository</SelectItem>
        </SelectContent>
      </Select>
      {scope === 'files' && (
        <>
          <label htmlFor={`${ids}-path`} className="text-[0.86rem] font-medium">
            Path pattern
          </label>
          <Input
            id={`${ids}-path`}
            ref={pathRef}
            value={path}
            placeholder="src/cache/**"
            spellCheck={false}
            autoComplete="off"
            aria-invalid={problem?.field === 'path' || undefined}
            aria-describedby={problem?.field === 'path' ? `${ids}-error` : undefined}
            onChange={(e) => setPath(e.target.value)}
            className="h-11 bg-card font-mono text-[0.84rem] sm:h-9"
          />
        </>
      )}
      <p className="text-[0.82rem] leading-snug text-muted-foreground">
        {waiting
          ? 'Check the statement and scope before you approve it.'
          : 'Changes apply to new reviews. Reviews that already ran stay as they are.'}
      </p>
      {(problem || error) && (
        <p id={`${ids}-error`} role="alert" className="text-[0.82rem] text-destructive">
          {problem?.message ?? error}
        </p>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-2 max-sm:[&>*]:min-h-11 max-sm:[&>button:not(:last-child)]:flex-1">
        <Button type="submit" disabled={pending}>
          {pending && <Spinner />}
          {waiting ? 'Approve' : 'Save changes'}
        </Button>
        {waiting && (
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => submit('pending')}
          >
            Save draft
          </Button>
        )}
        <Button type="button" variant="ghost" disabled={pending} onClick={() => onCancel(dirty)}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={pending}
          onClick={onDelete}
          className="text-destructive hover:text-destructive max-sm:w-full sm:ml-auto"
        >
          Delete
        </Button>
      </div>
    </form>
  )
}

function Row({
  repo,
  learning,
  editing,
  busy,
  error,
  editRef,
  onEdit,
  onSave,
  onCancel,
  onDelete,
}: {
  repo: Repository
  learning: Learning
  editing: boolean
  busy: boolean
  error?: string
  editRef: (el: HTMLButtonElement | null) => void
  onEdit: () => void
  onSave: (next: { text: string; path: string | null; state: Learning['state'] }) => void
  onCancel: (dirty: boolean) => void
  onDelete: () => void
}) {
  const from = `from PR ${learning.source.number}`
  return (
    <li className="border-t border-hair px-4 py-4 sm:px-6" aria-busy={busy || undefined}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <StateLabel state={learning.state} />
        {!editing && (
          <div className="flex flex-wrap items-center gap-1.5 max-sm:w-full max-sm:[&>*]:min-h-11">
            {learning.state === 'pending' ? (
              <Button
                size="sm"
                disabled={busy}
                aria-label={`Approve learning ${from}`}
                onClick={() =>
                  onSave({ text: learning.text, path: learning.path, state: 'active' })
                }
                className="max-sm:flex-1"
              >
                Approve
              </Button>
            ) : (
              <label className="mr-1.5 inline-flex min-h-8 cursor-pointer items-center gap-2 text-[0.84rem]">
                <Switch
                  aria-label={`Use learning ${from} in reviews of ${repo.fullName}`}
                  checked={learning.state === 'active'}
                  disabled={busy}
                  onCheckedChange={(on) =>
                    onSave({
                      text: learning.text,
                      path: learning.path,
                      state: on ? 'active' : 'disabled',
                    })
                  }
                />
                <span aria-hidden>Enabled</span>
              </label>
            )}
            <Button
              ref={editRef}
              size="sm"
              variant="outline"
              disabled={busy}
              aria-label={`${learning.state === 'pending' ? 'Review' : 'Edit'} learning ${from}`}
              onClick={onEdit}
              className="max-sm:flex-1"
            >
              {learning.state === 'pending' ? 'Review' : 'Edit'}
            </Button>
            <Button
              size="icon"
              variant="ghost"
              disabled={busy}
              aria-label={`Delete learning ${from}`}
              onClick={onDelete}
              className="text-muted-foreground hover:text-destructive max-sm:size-11"
            >
              <Trash2Icon aria-hidden />
            </Button>
          </div>
        )}
      </div>
      {!editing && (
        <p className="my-2 max-w-[66ch] text-[0.9rem] leading-relaxed [overflow-wrap:anywhere]">
          {learning.text}
        </p>
      )}
      <Meta learning={learning} editing={editing} />
      {editing && (
        <Editor
          learning={learning}
          pending={busy}
          error={error}
          onSave={onSave}
          onCancel={onCancel}
          onDelete={onDelete}
        />
      )}
      {!editing && error && (
        <p role="alert" className="mt-2 text-[0.82rem] text-destructive">
          {error}
        </p>
      )}
    </li>
  )
}

/**
 * Learnings for one repository, inside its settings card. Lists every learning with its state,
 * author, source and scope, edits one at a time and never approves anything implicitly.
 */
export function LearningsManager({
  repo,
  filter,
  onFilter,
  onBack,
  headingRef,
}: {
  repo: Repository
  filter: LearningFilter
  onFilter: (next: LearningFilter) => void
  onBack: () => void
  headingRef: RefObject<HTMLHeadingElement | null>
}) {
  const ids = useId()
  const query = useQuery(learningsQuery(repo.id))
  const update = useUpdateLearning(repo.id)
  const remove = useDeleteLearning(repo.id)
  const approval = useSetApproveLearnings()
  const [editing, setEditing] = useState<string>()
  const [busy, setBusy] = useState<string>()
  const [failure, setFailure] = useState<{ id: string; message: string }>()
  const [notice, setNotice] = useState('')
  const [deleting, setDeleting] = useState<Learning>()
  const [discard, setDiscard] = useState<string>()
  const editButtons = useRef(new Map<string, HTMLButtonElement>())

  useEffect(() => {
    headingRef.current?.focus()
  }, [headingRef])

  const items = query.data?.items ?? []
  const count = (state: Learning['state']) => items.filter((l) => l.state === state).length
  const shown = filter === 'all' ? items : items.filter((l) => l.state === filter)
  const publishing = repo.enabled && repo.publish

  const closeEditor = (id: string) => {
    setEditing(undefined)
    setFailure(undefined)
    requestAnimationFrame(() => editButtons.current.get(id)?.focus())
  }

  const save = (
    learning: Learning,
    next: { text: string; path: string | null; state: Learning['state'] },
  ) => {
    setBusy(learning.id)
    setFailure(undefined)
    setNotice('')
    update.mutate(
      // The copy this edit started from. A newer saved copy wins, and the list reloads.
      { learningId: learning.id, ...next, updatedAt: learning.updatedAt },
      {
        onSuccess: (saved) => {
          setEditing(undefined)
          setNotice(
            learning.state === 'pending' && saved.state === 'active'
              ? 'Approved. New reviews can use this learning.'
              : saved.state === 'disabled' && learning.state !== 'disabled'
                ? 'Disabled. New reviews won’t use this learning.'
                : saved.state === 'active' && learning.state === 'disabled'
                  ? 'Enabled. New reviews can use this learning again.'
                  : 'Saved.',
          )
        },
        onError: (error) => setFailure({ id: learning.id, message: errorMessage(error) }),
        onSettled: () => setBusy(undefined),
      },
    )
  }

  const filters: Array<{ value: LearningFilter; label: string }> = [
    { value: 'all', label: `All ${items.length}` },
    { value: 'pending', label: `Pending approval ${count('pending')}` },
    { value: 'active', label: `Active ${count('active')}` },
    { value: 'disabled', label: `Disabled ${count('disabled')}` },
  ]

  let body: ReactNode
  if (query.isPending) {
    body = (
      <div
        className="space-y-3 border-t border-hair px-4 py-5 sm:px-6"
        aria-label="Loading learnings"
      >
        <Skeleton className="h-4 w-32" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-4 w-48" />
      </div>
    )
  } else if (query.isError && !query.data) {
    body = (
      <div className="border-t border-hair px-4 py-6 sm:px-6" role="alert">
        <p className="text-[0.9rem] font-medium">Couldn’t load learnings.</p>
        <p className="mt-1 text-[0.84rem] text-muted-foreground">{errorMessage(query.error)}</p>
        <Button variant="outline" size="sm" className="mt-3" onClick={() => void query.refetch()}>
          Retry
        </Button>
      </div>
    )
  } else if (items.length === 0) {
    body = (
      <div className="border-t border-hair px-4 py-8 text-center sm:px-6">
        <p className="text-[0.92rem] font-medium">No learnings yet</p>
        <p className="mx-auto mt-1.5 max-w-[46ch] text-[0.84rem] leading-snug text-muted-foreground">
          {publishing
            ? 'Rook saves one when someone with write access explains a project convention in one of its review threads.'
            : 'Rook learns from replies in its review threads. That needs Automatic · Publish to GitHub.'}
        </p>
      </div>
    )
  } else if (shown.length === 0) {
    body = (
      <div className="border-t border-hair px-4 py-8 text-center sm:px-6">
        <p className="text-[0.9rem]">
          {filter === 'pending'
            ? 'No pending learnings.'
            : filter === 'active'
              ? 'No active learnings.'
              : 'No disabled learnings.'}
        </p>
        <Button variant="link" className="mt-1" onClick={() => onFilter('all')}>
          Show all
        </Button>
      </div>
    )
  } else {
    body = (
      <ul aria-label={`Learnings for ${repo.fullName}`} className="m-0 list-none p-0">
        {shown.map((learning) => (
          <Row
            key={learning.id}
            repo={repo}
            learning={learning}
            editing={editing === learning.id}
            busy={busy === learning.id}
            error={failure?.id === learning.id ? failure.message : undefined}
            editRef={(el) => {
              if (el) {
                editButtons.current.set(learning.id, el)
              } else {
                editButtons.current.delete(learning.id)
              }
            }}
            onEdit={() => {
              setFailure(undefined)
              setNotice('')
              setEditing(learning.id)
            }}
            onSave={(next) => save(learning, next)}
            onCancel={(dirty) => (dirty ? setDiscard(learning.id) : closeEditor(learning.id))}
            onDelete={() => {
              remove.reset()
              setDeleting(learning)
            }}
          />
        ))}
      </ul>
    )
  }

  return (
    <section aria-labelledby={`${ids}-title`}>
      <div className="px-4 pt-3 pb-4 sm:px-6 sm:pt-4 sm:pb-5">
        <button
          type="button"
          onClick={onBack}
          className="-ml-1 mb-2 inline-flex min-h-10 items-center gap-1.5 rounded-sm px-1 text-[0.86rem] font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
        >
          <ArrowLeftIcon aria-hidden className="size-4" />
          Repository settings
        </button>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5">
          <h3
            id={`${ids}-title`}
            ref={headingRef}
            tabIndex={-1}
            className="text-[1.15rem] font-semibold tracking-[-0.03em] outline-none max-sm:w-full"
          >
            Learnings
          </h3>
          <Select
            items={filters}
            value={filter}
            onValueChange={(v) => {
              const picked = filters.find((f) => f.value === v)
              if (picked) {
                onFilter(picked.value)
              }
            }}
          >
            <SelectTrigger aria-label="Filter learnings" className="h-11 w-full sm:h-9 sm:w-52">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {filters.map((f) => (
                <SelectItem key={f.value} value={f.value}>
                  {f.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <p className="mt-1.5 max-w-[64ch] text-[0.84rem] leading-snug text-muted-foreground">
          When someone with write access explains a project convention in one of Rook’s review
          threads, Rook saves it here. Active learnings guide new reviews of this repository. They
          never change which files Rook reads or hide a finding it verified.
        </p>
      </div>
      <div className="border-t border-hair px-4 py-4 sm:px-6">
        <label className="flex cursor-pointer items-start justify-between gap-4">
          <span className="min-w-0">
            <span className="block text-[0.9rem] font-medium">Approve learnings first</span>
            <span className="mt-0.5 block text-[0.82rem] leading-snug text-muted-foreground">
              New learnings wait here until you approve them. When this is off, they apply to the
              next review right away.
            </span>
          </span>
          <Switch
            aria-label={`Approve learnings first for ${repo.fullName}`}
            checked={repo.approveLearnings === true}
            disabled={approval.isPending}
            onCheckedChange={(on) =>
              approval.mutate({ id: repo.id, approveLearnings: Boolean(on) })
            }
            className="mt-0.5"
          />
        </label>
        {approval.isError && (
          <p role="alert" className="mt-1 text-[0.8rem] text-destructive">
            {errorMessage(approval.error)}
          </p>
        )}
      </div>
      {body}
      <p
        role="status"
        aria-live="polite"
        className={cn(
          notice ? 'border-t border-hair px-4 py-3 text-[0.84rem] text-success sm:px-6' : 'sr-only',
        )}
      >
        {notice}
      </p>
      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => {
          if (!open) {
            setDeleting(undefined)
          }
        }}
        title="Delete this learning?"
        description="Rook won’t use it again. Past reviews and replies on GitHub won’t change."
        confirmLabel="Delete"
        destructive
        pending={remove.isPending}
        error={remove.isError ? errorMessage(remove.error) : undefined}
        onConfirm={() => {
          if (!deleting) {
            return
          }
          const id = deleting.id
          remove.mutate(id, {
            onSuccess: () => {
              setDeleting(undefined)
              setEditing((current) => (current === id ? undefined : current))
              setNotice('Deleted. Rook won’t use this learning again.')
              requestAnimationFrame(() => headingRef.current?.focus())
            },
          })
        }}
      />
      <ConfirmDialog
        open={Boolean(discard)}
        onOpenChange={(open) => {
          if (!open) {
            setDiscard(undefined)
          }
        }}
        title="Discard your changes?"
        description="Your edits to this learning haven’t been saved."
        confirmLabel="Discard"
        onConfirm={() => {
          const id = discard
          setDiscard(undefined)
          if (id) {
            closeEditor(id)
          }
        }}
      />
    </section>
  )
}

/** Recent answers in threads and what they used, beside the switch that turns them on. */
export function ReplyUsage({
  totals,
}: {
  totals: {
    replies: number
    requests: number
    inputTokens: number | null
    outputTokens: number | null
  }
}) {
  if (totals.replies === 0) {
    return null
  }
  const tokens =
    totals.inputTokens === null || totals.outputTokens === null
      ? 'some token counts weren’t reported'
      : `${formatCount(totals.inputTokens)} input and ${formatCount(totals.outputTokens)} output tokens`
  return (
    <p className="mt-1.5 text-[0.8rem] leading-snug text-muted-foreground">
      Last 30 days: {plural(totals.replies, 'answer')}, {plural(totals.requests, 'model request')},{' '}
      {tokens}. Review usage is counted separately.
    </p>
  )
}
