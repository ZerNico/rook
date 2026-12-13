import { memo } from 'react'
import type { Finding } from '@rook/core'
import {
  ArrowRightLeftIcon,
  ChevronRightIcon,
  FileDiffIcon,
  FilePlus2Icon,
  FileXIcon,
} from 'lucide-react'
import { HighlightedText } from './code-block'
import { SeverityTag } from './status'
import { splitPath } from '../lib/diff'
import type { DiffFile } from '../lib/diff'
import type { Token } from '../lib/highlight'
import { renderInline } from '../lib/markdown'
import { cn } from '../lib/utils'

/**
 * The rows of the continuous diff. Each is a plain block so the same markup serves a diff
 * rendered in full and a virtualized one. Rows span the full code width; anything that should
 * stay readable while code scrolls sideways (file headers, hunk headers, findings) is a sticky
 * panel as wide as the visible area (`--diff-view`), and the line-number gutter sticks to the
 * left edge (`--diff-gutter`, `--diff-num`). Repository text is only ever rendered as text.
 */

export type DiffLineRow = DiffFile['hunks'][number]['lines'][number]

const STICKY_PANEL = 'sticky left-0 w-[var(--diff-view,100%)] max-w-full'

export function statusIcon(status: DiffFile['status']) {
  switch (status) {
    case 'added':
      return <FilePlus2Icon aria-hidden className="size-3.5 shrink-0 text-success" />
    case 'deleted':
      return <FileXIcon aria-hidden className="size-3.5 shrink-0 text-destructive" />
    case 'renamed':
      return <ArrowRightLeftIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
    default:
      return <FileDiffIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
  }
}

/**
 * A path with its directory quiet and its file name in front. `nameOnly` drops the directory
 * visually when the diff is narrow; it stays in the text and in the element's title.
 */
export function FilePath({
  path,
  className,
  nameOnly,
}: {
  path: string
  className?: string
  nameOnly?: boolean
}) {
  const { dir, name } = splitPath(path)
  return (
    <span className={cn('min-w-0 truncate font-mono', className)}>
      <span className={cn('text-muted-foreground', nameOnly && '@max-md/diff:hidden')}>{dir}</span>
      <span className="font-medium text-foreground">{name}</span>
    </span>
  )
}

export function FindingCount({ count, className }: { count: number; className?: string }) {
  return (
    <span
      className={cn(
        'tnum shrink-0 rounded-sm bg-accent-soft px-1.5 py-px text-[0.68rem] font-medium text-primary',
        className,
      )}
    >
      <span className="sr-only">{count === 1 ? '1 finding' : `${count} findings`}</span>
      <span aria-hidden>{count}</span>
    </span>
  )
}

export function ChangeCounts({ file }: { file: DiffFile }) {
  return (
    <span className="tnum flex shrink-0 gap-1.5 font-mono text-[0.72rem]">
      <span className="text-success">+{file.additions}</span>
      <span className="text-destructive">−{file.deletions}</span>
    </span>
  )
}

export const FileHeaderRow = memo(function FileHeaderRow({
  file,
  index,
  anchored,
  collapsed,
  onToggle,
}: {
  file: DiffFile
  index: number
  anchored: number
  collapsed: boolean
  onToggle: (index: number) => void
}) {
  return (
    <div
      data-diff-file-header=""
      data-path={file.path}
      data-file-index={index}
      className={cn(index > 0 && 'pt-3')}
    >
      <h3 className={cn(STICKY_PANEL, 'border-y border-border bg-subtle')}>
        <button
          type="button"
          aria-expanded={!collapsed}
          title={
            file.oldPath && file.status === 'renamed' ? `${file.oldPath} → ${file.path}` : file.path
          }
          onClick={() => onToggle(index)}
          className="group flex h-[34px] w-full min-w-0 items-center gap-2 px-2.5 text-left text-[0.78rem] outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset sm:px-3"
        >
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-90 motion-reduce:transition-none"
          />
          {statusIcon(file.status)}
          <FilePath path={file.path} className="flex-1" />
          {file.status === 'renamed' && file.oldPath && (
            <span className="hidden min-w-0 truncate font-mono text-muted-foreground @lg/diff:inline">
              ← {file.oldPath}
            </span>
          )}
          {anchored > 0 && <FindingCount count={anchored} />}
          <ChangeCounts file={file} />
        </button>
      </h3>
    </div>
  )
})

export function NoteRow({ note }: { note: 'binary' | 'empty' }) {
  return (
    <div data-diff-note="" className="h-9">
      <p
        className={cn(
          STICKY_PANEL,
          'flex h-full items-center px-3 text-[0.8rem] text-muted-foreground sm:px-4',
        )}
      >
        {note === 'binary' ? 'Binary file not shown.' : 'No textual changes.'}
      </p>
    </div>
  )
}

const HUNK_RANGE = /^(@@ [^@]*@@)(.*)$/

export function HunkRow({ header }: { header: string }) {
  const m = HUNK_RANGE.exec(header)
  return (
    <div data-diff-hunk="" className="h-6 bg-accent-soft font-mono text-[0.72rem]">
      <div
        className={cn(STICKY_PANEL, 'flex h-full items-center gap-2 overflow-hidden px-3')}
        title={header}
      >
        <span className="shrink-0 text-primary/80">{m?.[1] ?? header}</span>
        {m?.[2] && <span className="truncate text-muted-foreground">{m[2].trim()}</span>}
      </div>
    </div>
  )
}

export const LineRow = memo(function LineRow({
  path,
  line: l,
  tokens,
  flash,
  wrap,
  bothSides,
}: {
  path: string
  line: DiffLineRow
  tokens: ReadonlyArray<Token> | undefined
  flash: boolean
  wrap: boolean
  bothSides: boolean
}) {
  const number = 'w-[var(--diff-num)] shrink-0 px-1.5 text-right'
  return (
    <div
      data-line={l.kind !== 'del' ? l.newNo : undefined}
      data-old-line={l.kind === 'del' ? l.oldNo : undefined}
      data-path={path}
      data-kind={l.kind}
      data-target={flash ? '' : undefined}
      className={cn(
        'flex min-h-5 font-mono text-[0.75rem] leading-[18px]',
        l.kind === 'add' && 'bg-diff-add',
        l.kind === 'del' && 'bg-diff-del',
        flash && 'outline-2 -outline-offset-2 outline-primary',
      )}
    >
      <div
        className={cn(
          'tnum sticky left-0 z-[1] flex w-[var(--diff-gutter)] shrink-0 py-px text-muted-foreground/75 select-none',
          l.kind === 'add' && 'bg-diff-add-strong',
          l.kind === 'del' && 'bg-diff-del-strong',
          l.kind === 'ctx' && 'bg-background',
        )}
      >
        {bothSides && <span className={number}>{l.oldNo ?? ''}</span>}
        <span className={number}>{l.newNo ?? ''}</span>
        <span
          className={cn(
            'w-4 shrink-0 text-center',
            l.kind === 'add' && 'text-success',
            l.kind === 'del' && 'text-destructive',
          )}
        >
          {l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ''}
          <span className="sr-only">
            {l.kind === 'add' ? 'added' : l.kind === 'del' ? 'removed' : ''}
          </span>
        </span>
      </div>
      <div
        data-code=""
        className={cn(
          'min-w-0 flex-1 py-px pr-4 pl-1.5 [tab-size:4]',
          wrap ? 'break-words whitespace-pre-wrap [overflow-wrap:anywhere]' : 'whitespace-pre',
        )}
      >
        {l.text ? tokens ? <HighlightedText tokens={tokens} /> : l.text : ' '}
      </div>
    </div>
  )
})

export const FindingRow = memo(function FindingRow({ finding: f }: { finding: Finding }) {
  return (
    <div data-diff-finding="" className="border-y border-border bg-background py-2">
      <div className={cn(STICKY_PANEL, 'pr-3 pl-[calc(var(--diff-gutter)+0.25rem)]')}>
        <div className="max-w-prose rounded-r-sm border-l-2 border-primary bg-accent-soft/50 px-3 py-2 font-sans">
          <SeverityTag severity={f.severity} />
          <p className="mt-0.5 text-[0.86rem] leading-snug font-medium">{f.title}</p>
          <p className="mt-0.5 text-[0.8rem] leading-snug text-muted-foreground">
            {renderInline(f.explanation)}
          </p>
        </div>
      </div>
    </div>
  )
})
