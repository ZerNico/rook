import { useId, useState } from 'react'
import type { Publication } from '@rook/core'
import {
  CheckIcon,
  FileTextIcon,
  GitCommitHorizontalIcon,
  LockIcon,
  TriangleAlertIcon,
} from 'lucide-react'
import { RookMark } from './brand'
import { Markdown } from '../lib/markdown'
import { anchorState, lineText } from '../lib/diff'
import type { DiffFile } from '../lib/diff'
import { plural } from '../lib/format'
import { hasDescription } from '../lib/publish'
import { cn } from '../lib/utils'

/**
 * What Rook would post to GitHub, rendered from the same publication plan the publisher uses.
 * A preview never writes; this view says so and checks each anchor against the actual diff.
 */
export function PublicationPreview({
  appSlug,
  publication,
  files,
  preview,
  incomplete,
  partial,
}: {
  publication: Publication
  appSlug?: string
  files: Array<DiffFile>
  preview: boolean
  incomplete?: boolean
  /** The unfinished review covered enough to be posted automatically, with a note on its gap. */
  partial?: boolean
}) {
  const [raw, setRaw] = useState(false)
  const [rawDescription, setRawDescription] = useState(false)
  const descriptionHeading = useId()
  const commentHeading = useId()
  // Only a non-blank description is a second write; absent keeps the comment-only preview.
  const description = hasDescription(publication) ? publication.description : undefined
  const grouped = new Map<string, Publication['comments']>()
  for (const c of publication.comments) {
    grouped.set(c.path, [...(grouped.get(c.path) ?? []), c])
  }
  const unanchored = publication.comments.filter(
    (c) => files.length > 0 && anchorState(files, c.path, c.line) !== 'added',
  )

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-5 sm:px-6">
      <div className="flex items-start gap-2 rounded-md bg-muted px-3 py-2 text-[0.84rem] leading-snug">
        <LockIcon aria-hidden className="mt-[2px] size-3.5 shrink-0 text-muted-foreground" />
        <p>
          {incomplete
            ? preview
              ? 'This review is private and didn’t finish. Finish it before you publish.'
              : partial
                ? 'This review didn’t finish, but it covered enough of the change to post. The post says what Rook didn’t review. Activity shows whether posting worked.'
                : 'Rook doesn’t post findings from a review that didn’t finish. Its progress update may still show on GitHub.'
            : preview
              ? description
                ? publication.descriptionAtPlaceholder
                  ? 'Private preview. Rook adds its summary only where the PR description has a summary placeholder.'
                  : 'Private preview. Only Rook’s own section of the PR description will change.'
                : 'Nothing here has been written to GitHub yet. Rook never approves or requests changes.'
              : 'This is what Rook posts to GitHub. GitHub may leave out duplicate or outdated inline comments. Activity shows whether posting worked.'}
        </p>
      </div>

      {description !== undefined && (
        <section className="mt-6" aria-labelledby={descriptionHeading}>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <h3 id={descriptionHeading} className="text-eyebrow text-muted-foreground">
              PR description
            </h3>
            <FormatToggle
              label="Description format"
              raw={rawDescription}
              onChange={setRawDescription}
            />
          </div>

          <div
            data-testid="description-preview"
            className="overflow-hidden rounded-md border border-border"
          >
            <div className="flex items-center gap-2 border-b border-border bg-subtle px-3 py-1.5 text-[0.8rem]">
              <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="font-medium">Pull request description</span>
              <span className="rounded-full border border-border px-1.5 text-[0.66rem] text-muted-foreground">
                Rook’s section
              </span>
            </div>
            <Body raw={rawDescription} source={description} />
          </div>
        </section>
      )}

      <section className="mt-6" aria-labelledby={commentHeading}>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <h3 id={commentHeading} className="text-eyebrow text-muted-foreground">
            {description !== undefined ? 'Bot comment' : 'Summary comment'}
          </h3>
          <FormatToggle label="Summary format" raw={raw} onChange={setRaw} />
        </div>
        <CommentFrame appSlug={appSlug}>
          <Body raw={raw} source={publication.body} />
        </CommentFrame>
      </section>

      <section className="mt-8">
        <h3 className="mb-2 text-eyebrow text-muted-foreground">
          Inline comments{' '}
          <span className="tnum text-muted-foreground/70">{publication.comments.length}</span>
        </h3>
        {publication.comments.length === 0 ? (
          <p className="text-[0.88rem] text-muted-foreground">
            No inline comments. Findings that can’t be tied to a changed line go in the summary
            instead.
          </p>
        ) : (
          <>
            {unanchored.length > 0 && (
              <p className="mb-3 flex items-start gap-1.5 text-[0.84rem] text-warning">
                <TriangleAlertIcon aria-hidden className="mt-[2px] size-3.5 shrink-0" />
                {plural(unanchored.length, 'comment')} would not anchor to an added line in this
                diff. Check them before you turn on posting.
              </p>
            )}
            <div className="space-y-5">
              {[...grouped].map(([path, comments]) => (
                <div key={path}>
                  <div
                    className="mb-1.5 truncate font-mono text-[0.78rem] text-muted-foreground"
                    title={path}
                  >
                    {path}
                  </div>
                  <div className="space-y-2.5">
                    {comments.map((c, i) => (
                      <InlineComment
                        appSlug={appSlug}
                        key={`${c.line}-${i}`}
                        comment={c}
                        files={files}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </section>
    </div>
  )
}

function FormatToggle({
  label,
  raw,
  onChange,
}: {
  label: string
  raw: boolean
  onChange: (raw: boolean) => void
}) {
  return (
    <div role="group" aria-label={label} className="flex rounded-md bg-muted p-0.5 text-xs">
      {(
        [
          ['Rendered', false],
          ['Markdown', true],
        ] as const
      ).map(([name, value]) => (
        <button
          key={name}
          type="button"
          aria-pressed={raw === value}
          onClick={() => onChange(value)}
          className={cn(
            'rounded-[3px] px-2 py-0.5 font-medium text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
            raw === value && 'bg-background text-foreground shadow-xs',
          )}
        >
          {name}
        </button>
      ))}
    </div>
  )
}

function Body({ raw, source }: { raw: boolean; source: string }) {
  return raw ? (
    <pre className="overflow-x-auto px-3 py-2.5 font-mono text-[0.78rem] leading-relaxed whitespace-pre-wrap">
      {source}
    </pre>
  ) : (
    <div className="min-w-0 px-3 py-3 break-words">
      <Markdown source={source} />
    </div>
  )
}

function CommentFrame({ children, appSlug }: { children: React.ReactNode; appSlug?: string }) {
  return (
    <div className="overflow-hidden rounded-md border border-border">
      <div className="flex items-center gap-2 border-b border-border bg-subtle px-3 py-1.5 text-[0.8rem]">
        <RookMark className="size-5" />
        <span className="truncate font-medium">{appSlug ?? 'rook'}</span>
        <span className="rounded-full border border-border px-1.5 text-[0.66rem] text-muted-foreground">
          bot
        </span>
      </div>
      {children}
    </div>
  )
}

function InlineComment({
  appSlug,
  comment,
  files,
}: {
  appSlug?: string
  comment: Publication['comments'][number]
  files: Array<DiffFile>
}) {
  const state = files.length ? anchorState(files, comment.path, comment.line) : undefined
  const start = comment.startLine ?? comment.line
  const lines = Array.from({ length: comment.line - start + 1 }, (_, i) =>
    lineText(files, comment.path, start + i),
  )
  const code = lines.some((l) => l === undefined) ? undefined : lines.join('\n')
  // A committable suggestion: the author can apply it on GitHub. Rook never does.
  const suggestion = comment.body.includes('\n```suggestion\n')
  return (
    <CommentFrame appSlug={appSlug}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border px-3 py-1 text-[0.74rem] text-muted-foreground">
        <span className="font-mono">
          {start < comment.line ? `lines ${start} to ${comment.line}` : `line ${comment.line}`}
        </span>
        {suggestion && (
          <span className="inline-flex items-center gap-1">
            <GitCommitHorizontalIcon aria-hidden className="size-3" /> Suggested change
          </span>
        )}
        {state === 'added' && (
          <span className="ml-auto inline-flex items-center gap-1 text-success">
            <CheckIcon aria-hidden className="size-3" /> anchors to an added line
          </span>
        )}
        {state && state !== 'added' && (
          <span className="ml-auto inline-flex items-center gap-1 text-warning">
            <TriangleAlertIcon aria-hidden className="size-3" />
            {state === 'context' ? 'unchanged line' : 'not in diff'}
          </span>
        )}
      </div>
      {code !== undefined && (
        <pre className="overflow-x-auto border-b border-border bg-diff-add px-3 py-1 font-mono text-[0.74rem] leading-snug">
          {code || ' '}
        </pre>
      )}
      <div className="px-3 py-2.5">
        <Markdown source={comment.body} className="text-[0.88rem]" />
        {suggestion && (
          <p className="mt-2 text-[0.78rem] leading-snug text-muted-foreground">
            The author can apply this change on GitHub. Rook never applies it.
          </p>
        )}
      </div>
    </CommentFrame>
  )
}
