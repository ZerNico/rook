import type { ReactNode } from 'react'
import { useState } from 'react'
import type { Review } from '@rook/core'
import { StepForwardIcon } from 'lucide-react'
import { canContinue, seriesModel } from '../lib/series'
import { formatCount, shortSha } from '../lib/format'
import { ConfirmDialog } from './confirm-dialog'
import { Button } from './ui/button'
import { AutoContinueField } from './auto-continue-field'
import { parseTotalTokens } from '../lib/auto-continue'
import { AutoContinuePanel } from './auto-continue-panel'

export interface SeriesNav {
  previous?: ReactNode
  next?: ReactNode
}

/** A finished series needs no progress card. When there is work left, say what
 * remains and how to continue it, rather than describing every scheduling pass. */
export function SeriesPanel({
  review,
  totalLines,
  nav,
  onContinue,
  pending,
  disabled,
}: {
  review: Review
  totalLines?: number
  nav?: SeriesNav
  onContinue?: (maxTotalTokens?: number) => void
  pending?: boolean
  disabled?: boolean
}) {
  const [confirm, setConfirm] = useState(false)
  const [budget, setBudget] = useState<string>()
  const parsed = budget === undefined ? undefined : parseTotalTokens(budget)
  const maxTotalTokens = parsed && 'value' in parsed ? parsed.value : undefined
  const model = seriesModel(review)
  const series = review.series
  const auto = review.autoContinue?.status === 'active'
  if (review.phase !== 'incomplete' || !model || !series) {
    return null
  }
  const lines =
    totalLines ?? (series.pass === 1 ? review.result?.coverage?.changedLines : undefined)
  const left = lines !== undefined ? lines - series.reviewedLines : undefined
  const continuable = canContinue(review) && onContinue
  const heading = series.nextId
    ? 'Continued in another pass'
    : model.remaining
      ? `${formatCount(model.remaining)} ${model.remaining === 1 ? 'file' : 'files'} remaining`
      : 'Some checks did not finish'
  return (
    <section
      aria-label="Review series"
      className="mb-5 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-3 rounded-lg border border-warning/25 bg-warning/5 px-4 py-3"
    >
      <div className="min-w-0 flex-1 basis-52">
        <h2 className="text-[.98rem] font-semibold text-warning">{heading}</h2>
        <p className="mt-1 text-[.86rem] text-muted-foreground">
          {model.files} files reviewed
          {left !== undefined && left > 0 ? ` · ${formatCount(left)} changed lines remaining` : ''}.
        </p>
        {!auto && !series.nextId && (
          <p className="mt-1 text-[.83rem] text-muted-foreground">
            {review.result?.diagnostics?.stops.some(
              (s) => s.stage === 'investigation' && s.code === 'requests',
            )
              ? 'This pass ran out of model requests.'
              : review.result?.diagnostics?.stops.some((s) => s.code === 'tokens')
                ? 'This pass ran out of tokens.'
                : 'Some changes need another look.'}
          </p>
        )}
      </div>
      {nav?.next}
      {continuable && (
        <>
          <Button
            size="sm"
            disabled={disabled || pending}
            onClick={() => {
              setBudget(undefined)
              setConfirm(true)
            }}
            className="@max-sm/detail:w-full @max-sm/detail:h-10"
          >
            <StepForwardIcon data-icon="inline-start" />
            Continue review
          </Button>
          <ConfirmDialog
            open={confirm}
            onOpenChange={setConfirm}
            title="Continue this review?"
            description={`Review the remaining changes at ${shortSha(review.pr.headSha)} with a fresh budget.`}
            confirmLabel={budget === undefined ? 'Start another pass' : 'Continue automatically'}
            confirmDisabled={budget !== undefined && maxTotalTokens === undefined}
            pending={pending}
            onConfirm={() => {
              onContinue?.(maxTotalTokens)
              setConfirm(false)
            }}
          >
            {series.pass < 31 && (
              <AutoContinueField
                resuming
                enabled={budget !== undefined}
                onEnabledChange={(enabled) => setBudget(enabled ? '' : undefined)}
                text={budget ?? ''}
                onTextChange={setBudget}
                parsed={parsed}
                perPass={undefined}
                perPassState="unavailable"
                host={review.model}
              />
            )}
            <p className="text-sm text-muted-foreground">
              Your provider may charge for this pass
              {budget !== undefined ? ' and each additional pass' : ''}.{' '}
              {!review.preview
                ? 'When the whole review is done, Rook posts it to GitHub like the original automatic review.'
                : review.series && review.series.pass > 1
                  ? 'If this review started automatically with posting on, Rook posts it to GitHub once it is done.'
                  : 'Nothing is posted to GitHub.'}
            </p>
          </ConfirmDialog>
        </>
      )}
      {review.autoContinue && <AutoContinuePanel review={review} />}
    </section>
  )
}
