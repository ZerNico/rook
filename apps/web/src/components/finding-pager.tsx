import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { Finding, Severity } from '@rook/core'
import {
  BadgeCheckIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  GitCompareIcon,
  SignalHighIcon,
  SignalLowIcon,
  SignalMediumIcon,
  TriangleAlertIcon,
  WrenchIcon,
} from 'lucide-react'
import { Popover, PopoverTrigger, PopoverTitle, PopoverContent } from './ui/popover'
import { Button } from './ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible'
import { Disclosure } from './disclosure'
import { CodeBlock, HighlightedText } from './code-block'
import { renderInline } from '../lib/markdown'
import { anchorState, highlightFile } from '../lib/diff'
import type { DiffFile, DiffLineKind } from '../lib/diff'
import { languageLabel } from '../lib/highlight'
import type { Token } from '../lib/highlight'
import { useHotkey } from '../lib/hotkeys'
import { findingKey } from '../lib/review'
import { cn } from '../lib/utils'

/* -------------------------------------------------------------------------------------------- */
/* Pure helpers                                                                                  */
/* -------------------------------------------------------------------------------------------- */

export const SEVERITY_LABEL: Record<Severity, string> = {
  critical: 'Critical',
  major: 'Major',
  minor: 'Minor',
}

/** Stable DOM id for a finding, used by `?finding=` deep links and in-page anchors. */
export function findingDomId(f: { path: string; line: number; title: string }) {
  return `finding-${encodeURIComponent(findingKey(f))}`
}

export interface ContextRow {
  kind: DiffLineKind
  oldNo?: number
  newNo?: number
  tokens: ReadonlyArray<Token>
  /** The line the finding points at. */
  mark: boolean
}

export interface FindingContext {
  path: string
  rows: Array<ContextRow>
  /** First and last new-side line numbers shown. */
  from: number
  to: number
}

/**
 * The diff lines around a finding, taken from the hunk that contains its line on the new side.
 * Returns undefined when the line is not part of the captured diff; callers say so instead of
 * guessing. Deleted lines inside the window are kept so the change reads as it was made.
 */
export function findingContext(
  files: ReadonlyArray<DiffFile>,
  path: string,
  line: number,
  radius = 3,
  highlighted?: Array<Array<Array<Token>>>,
): FindingContext | undefined {
  const file = files.find((f) => f.path === path)
  if (!file) {
    return undefined
  }
  for (const [h, hunk] of file.hunks.entries()) {
    const at = hunk.lines.findIndex((l) => l.newNo === line && l.kind !== 'del')
    if (at < 0) {
      continue
    }
    // Count the window in new-side lines so deletions do not eat the visible context.
    let start = at
    for (let seen = 0; start > 0 && seen < radius;) {
      start -= 1
      if (hunk.lines[start].kind !== 'del') {
        seen += 1
      }
    }
    let end = at
    for (let seen = 0; end < hunk.lines.length - 1 && seen < radius;) {
      end += 1
      if (hunk.lines[end].kind !== 'del') {
        seen += 1
      }
    }
    const tokens = highlighted ?? highlightFile(file)
    const rows = hunk.lines.slice(start, end + 1).map((l, i) => ({
      kind: l.kind,
      oldNo: l.oldNo,
      newNo: l.newNo,
      tokens: tokens[h]?.[start + i] ?? [{ kind: 'plain' as const, text: l.text }],
      mark: start + i === at,
    }))
    const numbers = rows.flatMap((r) => (r.newNo === undefined ? [] : [r.newNo]))
    return { path, rows, from: numbers[0] ?? line, to: numbers.at(-1) ?? line }
  }
  return undefined
}

/** Plain text for "Copy finding": everything a reader needs without opening Rook. */
export function findingText(f: Finding): string {
  const parts = [`${f.title} (${SEVERITY_LABEL[f.severity]})\n${f.path}:${f.line}`, f.explanation]
  if (f.failureScenario && f.failureScenario !== f.explanation) {
    parts.push(`How it fails: ${f.failureScenario}`)
  }
  if (f.suggestion) {
    parts.push(`Suggested fix:\n${f.suggestion}`)
  }
  if (f.evidence.length) {
    parts.push(`Evidence:\n${f.evidence.map((e) => `- ${e}`).join('\n')}`)
  }
  return parts.join('\n\n')
}

/** The code inside a fenced suggestion, or the suggestion text itself. */
export function suggestionCode(text: string): string | undefined {
  return /^```[\w+-]*\n([\s\S]+)\n```$/u.exec(text.trim())?.[1]
}

/* -------------------------------------------------------------------------------------------- */
/* Copy                                                                                          */
/* -------------------------------------------------------------------------------------------- */

type CopyState = 'idle' | 'copied' | 'failed'

function useCopy() {
  const [state, setState] = useState<CopyState>('idle')
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const settle = (next: CopyState) => {
    clearTimeout(timer.current)
    setState(next)
    timer.current = setTimeout(() => setState('idle'), 1800)
  }
  const copy = (text: string) => {
    let write: Promise<void>
    try {
      // Missing on plain-HTTP origins and in some embedded browsers.
      write = navigator.clipboard.writeText(text)
    } catch {
      settle('failed')
      return
    }
    void write.then(
      () => settle('copied'),
      () => settle('failed'),
    )
  }
  return { state, copy }
}

/**
 * Copies `text` and confirms in place (icon, label and a polite announcement). The clipboard is
 * unavailable on plain-HTTP origins; the button then says so instead of pretending.
 */
export function CopyButton({
  text,
  label,
  variant = 'ghost',
  iconOnly = false,
  className,
}: {
  text: string
  label: string
  variant?: 'ghost' | 'outline'
  iconOnly?: boolean
  className?: string
}) {
  const { state, copy } = useCopy()
  const shown = state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy unavailable' : label
  return (
    <>
      <Button
        variant={variant}
        size={iconOnly ? 'icon-sm' : 'sm'}
        aria-label={iconOnly ? shown : undefined}
        title={iconOnly ? label : undefined}
        className={className}
        onClick={() => copy(text)}
      >
        {state === 'copied' ? (
          <CheckIcon data-icon="inline-start" className="text-success" />
        ) : (
          <CopyIcon data-icon="inline-start" />
        )}
        {!iconOnly && shown}
      </Button>
      <span role="status" className="sr-only">
        {state === 'copied' ? `${label}: copied` : state === 'failed' ? 'Copy unavailable' : ''}
      </span>
    </>
  )
}

/* -------------------------------------------------------------------------------------------- */
/* Presentation                                                                                  */
/* -------------------------------------------------------------------------------------------- */

const SEVERITY_STYLE: Record<Severity, { icon: typeof SignalHighIcon; tone: string }> = {
  critical: { icon: SignalHighIcon, tone: 'text-destructive bg-destructive/12' },
  major: { icon: SignalMediumIcon, tone: 'text-warning bg-warning/12' },
  minor: { icon: SignalLowIcon, tone: 'text-muted-foreground bg-muted' },
}

export function SeverityBadge({ severity }: { severity: Severity }) {
  const { icon: Icon, tone } = SEVERITY_STYLE[severity]
  return (
    <span
      data-severity={severity}
      className={cn(
        'inline-flex h-[1.4rem] items-center gap-1 rounded-md px-1.5 text-xs leading-none font-semibold whitespace-nowrap',
        tone,
      )}
    >
      <Icon aria-hidden className="size-3.5" strokeWidth={2.6} />
      {SEVERITY_LABEL[severity]}
    </span>
  )
}

function CodeContext({ context, findingLine }: { context: FindingContext; findingLine: number }) {
  const code = context.rows
    .filter((r) => r.kind !== 'del')
    .map((r) => r.tokens.map((t) => t.text).join(''))
    .join('\n')
  const name = context.path.slice(context.path.lastIndexOf('/') + 1)
  const ext = name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.') + 1) : ''
  return (
    <figure className="m-0 mt-4 overflow-hidden rounded-lg border border-border bg-subtle">
      <figcaption className="flex h-9 items-center gap-2 border-b border-border bg-[color-mix(in_oklch,var(--card)_66%,var(--muted))] pr-1.5 pl-3 font-mono text-xs text-muted-foreground">
        <span
          title={languageLabel(context.path)}
          className="shrink-0 font-sans text-[0.66rem] font-bold tracking-tight text-[color-mix(in_oklch,var(--primary),var(--foreground)_30%)] uppercase"
        >
          {ext.slice(0, 4) || 'TXT'}
        </span>
        <span className="min-w-0 truncate text-foreground" title={context.path}>
          {context.path}
        </span>
        <span className="tnum shrink-0 text-muted-foreground/80">
          {context.from === context.to ? context.from : `${context.from}–${context.to}`}
        </span>
        <span className="flex-1" />
        <CopyButton text={code} label="Copy code" iconOnly />
      </figcaption>
      <div
        tabIndex={0}
        role="region"
        aria-label={`Code around ${context.path} line ${findingLine}`}
        className="overflow-x-auto py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
      >
        <code className="block w-max min-w-full font-mono text-[0.8rem] leading-[1.7]">
          {context.rows.map((r, i) => (
            <span
              key={i}
              data-kind={r.kind}
              data-mark={r.mark ? '' : undefined}
              aria-current={r.mark ? 'true' : undefined}
              className={cn(
                'relative grid grid-cols-[2.6rem_1.5rem_1fr] pr-6 whitespace-pre @max-md/detail:grid-cols-[2.2rem_1.3rem_1fr]',
                r.kind === 'add' && 'bg-diff-add',
                r.kind === 'del' && 'bg-diff-del',
                r.mark && 'bg-diff-add-strong',
                r.mark && r.kind === 'ctx' && 'bg-accent-soft',
              )}
            >
              {r.mark && (
                <span
                  aria-hidden
                  className="absolute top-[calc(50%-3px)] left-2 size-1.5 rounded-full bg-destructive @max-md/detail:left-1"
                />
              )}
              <span className="tnum pr-0.5 text-right text-[0.75rem] text-muted-foreground select-none">
                {r.kind === 'del' ? r.oldNo : r.newNo}
              </span>
              <span
                aria-hidden
                className={cn(
                  'text-center text-[0.75rem] select-none',
                  r.kind === 'add' && 'text-success',
                  r.kind === 'del' && 'text-destructive',
                )}
              >
                {r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : ''}
              </span>
              <span>
                {r.kind !== 'ctx' && (
                  <span className="sr-only">{r.kind === 'add' ? 'Added: ' : 'Removed: '}</span>
                )}
                <HighlightedText tokens={r.tokens} />
              </span>
            </span>
          ))}
        </code>
      </div>
    </figure>
  )
}

function PagerButton({
  label,
  shortcut,
  disabled,
  onClick,
  children,
}: {
  label: string
  shortcut: string
  disabled: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Button
      variant="outline"
      size="icon-xs"
      aria-label={label}
      aria-keyshortcuts={shortcut}
      title={`${label} (${shortcut})`}
      disabled={disabled}
      onClick={onClick}
      className="size-8 text-foreground @max-md/detail:size-10"
    >
      {children}
    </Button>
  )
}

export interface FindingPagerProps {
  /** Findings in display order (already sorted). */
  findings: ReadonlyArray<Finding>
  files: Array<DiffFile>
  /** `?finding=` deep link; selects that finding when it exists. */
  focusKey?: string
  onIssueChange?: (issue: number) => void
  onViewInDiff: (path: string, line: number) => void
  /** `[` and `]` step through findings while true. */
  keyboard?: boolean
}

/**
 * One finding at a time, in the order findings are sorted. Selection is kept by key, so a live
 * update that inserts a finding does not move the reader to a different one.
 */
export function FindingPager({
  findings,
  files,
  focusKey,
  onIssueChange,
  onViewInDiff,
  keyboard = true,
}: FindingPagerProps) {
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<string | undefined>(focusKey)
  const [syncedFocus, setSyncedFocus] = useState(focusKey)
  if (focusKey !== syncedFocus) {
    setSyncedFocus(focusKey)
    if (focusKey) {
      setSelected(focusKey)
    }
  }
  // Older links identify the location and title only.
  const found = findings.findIndex(
    (f) => findingKey(f) === selected || `${f.path}:${f.line}:${f.title}` === selected,
  )
  const index = found >= 0 ? found : 0
  const finding = findings[index]
  const total = findings.length
  const titleRef = useRef<HTMLHeadingElement>(null)

  const go = (delta: number, moveFocus = false) => {
    const next = findings[index + delta]
    if (!next) {
      return
    }
    setSelected(findingKey(next))
    onIssueChange?.(index + delta + 1)
    setOpen(false)
    if (moveFocus) {
      requestAnimationFrame(() => titleRef.current?.focus({ preventScroll: false }))
    }
  }
  useHotkey('[', () => go(-1, true), keyboard && total > 1)
  useHotkey(']', () => go(1, true), keyboard && total > 1)

  if (!finding) {
    return null
  }
  return (
    <section aria-label="Findings" className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex items-center gap-3">
          <SeverityBadge severity={finding.severity} />
          <span
            className="inline-flex items-center gap-1 text-xs font-medium text-success"
            title="A separate check confirmed this before Rook reported it"
          >
            <BadgeCheckIcon aria-hidden className="size-3.5" />
            Verified
          </span>
        </div>
        {total > 1 && (
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground tnum">
            <Popover open={open} onOpenChange={setOpen}>
              <PopoverTrigger
                render={<Button variant="ghost" size="sm" />}
                aria-label={`Choose finding, ${index + 1} of ${total}`}
                className="gap-1 px-2 text-sm @max-md/detail:h-10"
              >
                <span aria-live="polite" aria-atomic>
                  {index + 1} of {total}
                </span>
                <ChevronDownIcon className="size-3.5" aria-hidden />
              </PopoverTrigger>
              <PopoverContent align="end" className="w-[min(26rem,calc(100vw-2rem))]">
                <PopoverTitle className="border-b border-border px-3 py-2">Findings</PopoverTitle>
                <div className="max-h-[50dvh] overflow-y-auto p-1">
                  {findings.map((item, i) => (
                    <button
                      type="button"
                      key={findingKey(item)}
                      aria-current={i === index ? 'true' : undefined}
                      className="flex w-full items-start gap-2 rounded-md p-2 text-left hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring aria-current:bg-accent-soft"
                      onClick={() => go(i - index, true)}
                    >
                      <SeverityBadge severity={item.severity} />
                      <span className="min-w-0">
                        <span className="line-clamp-2 text-[.85rem] font-medium [overflow-wrap:anywhere]">
                          {item.title}
                        </span>
                        <code className="block truncate text-xs text-muted-foreground">
                          {item.path}:{item.line}
                        </code>
                      </span>
                    </button>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
            <div className="ml-1 flex items-center gap-1">
              <PagerButton
                label="Previous finding"
                shortcut="["
                disabled={index === 0}
                onClick={() => go(-1)}
              >
                <ChevronLeftIcon aria-hidden className="size-3.5" />
              </PagerButton>
              <PagerButton
                label="Next finding"
                shortcut="]"
                disabled={index === total - 1}
                onClick={() => go(1)}
              >
                <ChevronRightIcon aria-hidden className="size-3.5" />
              </PagerButton>
            </div>
          </div>
        )}
      </div>
      {/* Keyed so the suggested-fix toggle and copy state reset per finding. */}
      <FindingArticle
        key={findingKey(finding)}
        finding={finding}
        files={files}
        onViewInDiff={onViewInDiff}
        titleRef={titleRef}
      />
    </section>
  )
}

function FindingArticle({
  finding: f,
  files,
  onViewInDiff,
  titleRef,
}: {
  finding: Finding
  files: Array<DiffFile>
  onViewInDiff: (path: string, line: number) => void
  titleRef: React.RefObject<HTMLHeadingElement | null>
}) {
  const hasDiff = files.length > 0
  const anchor = hasDiff ? anchorState(files, f.path, f.line) : undefined
  const context = useMemo(
    () => (hasDiff ? findingContext(files, f.path, f.line) : undefined),
    [files, f.path, f.line, hasDiff],
  )
  const [fixOpen, setFixOpen] = useState(false)
  const code = f.suggestion ? suggestionCode(f.suggestion) : undefined

  return (
    <article id={findingDomId(f)} className="mt-3 min-w-0 scroll-mt-4">
      <h3
        ref={titleRef}
        tabIndex={-1}
        className="text-[1.2rem] leading-[1.37] font-semibold tracking-[-0.025em] outline-none [overflow-wrap:anywhere] @max-md/detail:text-[1.13rem]"
      >
        {renderInline(f.title)}
      </h3>
      <div className="mt-1 flex min-w-0 items-center gap-2">
        <p className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={f.path}>
          {f.path}:{f.line}
        </p>
        {hasDiff && (
          <Button
            variant="ghost"
            size="sm"
            className="h-8 shrink-0 gap-1 px-2 text-primary @max-sm/detail:h-10"
            onClick={() => onViewInDiff(f.path, f.line)}
          >
            <GitCompareIcon data-icon="inline-start" />
            View in diff
          </Button>
        )}
      </div>
      <div className="mt-2.5 space-y-3 text-[0.94rem] leading-[1.57] text-[color-mix(in_oklch,var(--foreground)_76%,var(--muted-foreground))] [overflow-wrap:anywhere] @max-md/detail:text-[0.9rem]">
        <p>{renderInline(f.explanation)}</p>
        {f.failureScenario && f.failureScenario !== f.explanation && (
          <p>
            <span className="font-medium text-foreground">How it fails. </span>
            {renderInline(f.failureScenario)}
          </p>
        )}
      </div>
      {context && <CodeContext context={context} findingLine={f.line} />}
      {anchor && anchor !== 'added' && (
        <p className="mt-3 flex items-start gap-1.5 text-[0.84rem] text-warning">
          <TriangleAlertIcon aria-hidden className="mt-[3px] size-3.5 shrink-0" />
          {anchor === 'missing'
            ? 'This line isn’t in the diff, so it can’t get an inline comment. It would only appear in the summary.'
            : 'This line didn’t change. Inline comments only go on added lines.'}
        </p>
      )}
      <Collapsible open={fixOpen} onOpenChange={setFixOpen}>
        <div className="mt-4 flex flex-wrap items-center gap-2 @max-sm/detail:gap-1.5">
          {f.suggestion && (
            <CollapsibleTrigger className="inline-flex min-h-8 items-center gap-1.5 rounded-md px-0.5 text-[0.88rem] font-medium text-primary outline-none hover:underline hover:underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring/50 @max-sm/detail:w-full">
              <WrenchIcon aria-hidden className="size-4" />
              {fixOpen ? 'Hide suggested fix' : 'Suggested fix'}
              {fixOpen ? (
                <ChevronDownIcon aria-hidden className="size-3.5" />
              ) : (
                <ChevronRightIcon aria-hidden className="size-3.5" />
              )}
            </CollapsibleTrigger>
          )}
          <span className="flex-1 @max-sm/detail:hidden" />
          <CopyButton
            text={findingText(f)}
            label="Copy finding"
            variant="outline"
            className="@max-sm/detail:flex-1"
          />
        </div>
        {f.suggestion && (
          <CollapsibleContent>
            <div className="mt-4 border-t border-border pt-4 text-[0.92rem] leading-relaxed [overflow-wrap:anywhere]">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">Suggested fix</span>
                <CopyButton text={code ?? f.suggestion} label="Copy fix" />
              </div>
              {code ? (
                <CodeBlock code={code} path={f.path} />
              ) : (
                <p className="whitespace-pre-wrap text-[color-mix(in_oklch,var(--foreground)_76%,var(--muted-foreground))]">
                  {renderInline(f.suggestion)}
                </p>
              )}
            </div>
          </CollapsibleContent>
        )}
      </Collapsible>
      {f.evidence.length > 0 && (
        <Disclosure title="Evidence" count={f.evidence.length} className="mt-5">
          <ul className="m-0 list-none space-y-2 p-0">
            {f.evidence.map((e, i) => (
              <li key={i} className="text-[0.86rem] leading-snug text-muted-foreground">
                {renderInline(e)}
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
    </article>
  )
}
