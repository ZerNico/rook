import { useState } from 'react'
import type { Publication, Review } from '@rook/core'
import { SendIcon } from 'lucide-react'
import { Button } from './ui/button'
import { Spinner } from './ui/spinner'
import { ConfirmDialog } from './confirm-dialog'
import { FormError } from './form'
import { plural, shortSha } from '../lib/format'
import { publishTarget } from '../lib/publish'
import type { PublishTarget } from '../lib/publish'

/** Supplied by the route. The demo never provides one, so it can never offer to publish. */
export interface PublishState {
  run: (confirmation: string) => void
  pending: boolean
  error?: string
  reset: () => void
}

/**
 * The one explicit way to post a private review. It sits in the GitHub preview, asks for a
 * confirmation that names exactly what will be posted, and sends the digest captured when the
 * dialog opened. If the preview changes underneath an open dialog it refuses to publish.
 */
export function PublishPanel({
  review,
  publication,
  publish,
  publishing,
}: {
  review: Review
  publication?: Publication
  publish: PublishState
  publishing: boolean
}) {
  const [target, setTarget] = useState<PublishTarget>()
  const current = publishTarget(review, publication)
  // The route keeps the dialog's snapshot; the review flipping to published closes it.
  const open = target !== undefined && review.preview
  // A plan that gained or lost the description edit is a different publish, even before its
  // digest arrives.
  const stale =
    target !== undefined &&
    (current?.confirmation !== target.confirmation || current?.description !== target.description)
  const error = publish.error

  const close = (next: boolean) => {
    if (!next) {
      setTarget(undefined)
      publish.reset()
    }
  }

  let panel: React.ReactNode = null
  if (publishing) {
    panel = (
      <PanelFrame>
        <p role="status" className="flex items-center gap-2 text-[0.88rem] font-medium">
          <Spinner /> Publishing to GitHub…
        </p>
        <p className="text-[0.82rem] leading-snug text-muted-foreground">
          Rook may already be writing to GitHub. Keep this page open until it finishes.
        </p>
      </PanelFrame>
    )
  } else if (current) {
    panel = (
      <PanelFrame>
        <div className="min-w-0 flex-1">
          <p className="text-[.88rem] font-medium">
            {current.description ? 'Update PR description and bot comment' : 'Update bot comment'}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {current.comments
              ? `Up to ${plural(current.comments, 'inline comment')}`
              : 'No inline comments'}{' '}
            · One-time publish
          </p>
        </div>
        <Button
          className="h-10 w-full sm:h-9 sm:w-auto"
          aria-haspopup="dialog"
          onClick={() => {
            publish.reset()
            setTarget(current)
          }}
        >
          <SendIcon data-icon="inline-start" />
          Publish to GitHub
        </Button>
        {error && !open && (
          <div className="basis-full">
            <FormError>{error}</FormError>
          </div>
        )}
      </PanelFrame>
    )
  } else if (error && !open) {
    panel = (
      <div className="mx-auto w-full max-w-3xl px-4 pt-5 sm:px-6">
        <FormError>{error}</FormError>
      </div>
    )
  }

  return (
    <>
      {panel}
      {target && (
        <ConfirmDialog
          open={open}
          onOpenChange={close}
          title="Publish this review to GitHub?"
          description="Rook will update its bot comment. You can’t undo this from Rook."
          confirmLabel="Publish now"
          pending={publish.pending}
          confirmDisabled={stale}
          error={error}
          onConfirm={() => publish.run(target.confirmation)}
        >
          <Summary review={review} target={target} />
          {stale && (
            <p
              role="alert"
              className="rounded-md bg-warning/10 px-2.5 py-2 text-[0.84rem] leading-snug text-warning"
            >
              The preview changed after this dialog opened. Close it and review the updated preview
              before publishing.
            </p>
          )}
        </ConfirmDialog>
      )}
    </>
  )
}

function PanelFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-3xl px-4 pt-5 sm:px-6">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-md border border-border bg-subtle px-3 py-3">
        {children}
      </div>
    </div>
  )
}

function Summary({ review, target }: { review: Review; target: PublishTarget }) {
  return (
    <div className="space-y-3">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[0.88rem]">
        <Row label="Repository">
          <span className="font-mono break-all">{review.repo}</span>
        </Row>
        <Row label="Pull request">
          <span className="font-mono">#{review.pr.number}</span>
        </Row>
        <Row label="Commit">
          <span className="font-mono" title={review.pr.headSha}>
            {shortSha(review.pr.headSha)}
          </span>
        </Row>
        {target.description && (
          <Row label="PR description">
            Edited. Rook adds or replaces its own summary section. The rest stays as written.
          </Row>
        )}
        <Row label="Inline comments">
          {target.comments === 0
            ? target.description
              ? 'None. Only the bot comment and the description section are posted.'
              : 'None. Only the summary is posted.'
            : `Up to ${target.comments}. GitHub may omit duplicate or outdated ones.`}
        </Row>
        {target.passes && (
          <Row label="Scope">Whole review, {plural(target.passes, 'pass', 'passes')}</Row>
        )}
      </dl>
      <p className="text-sm leading-relaxed text-muted-foreground">
        Rook never approves or requests changes. Automatic posting and repository settings stay as
        they are.
      </p>
    </div>
  )
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="contents">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  )
}
