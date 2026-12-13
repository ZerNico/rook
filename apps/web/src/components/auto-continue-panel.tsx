import type { Review } from '@rook/core'
import { CircleAlertIcon, RepeatIcon } from 'lucide-react'
import { autoContinueModel } from '../lib/auto-continue'
import { cn } from '../lib/utils'

/**
 * Budget, reported spend and state of a private review that may continue by itself. Quiet by
 * design: one line of state, the two numbers, and a short note on what the number means.
 * Cancelling stays in the header while a pass is running; nothing here starts or stops work.
 */
export function AutoContinuePanel({ review }: { review: Pick<Review, 'autoContinue'> }) {
  const model = autoContinueModel(review)
  if (!model) {
    return null
  }
  const warn = !model.running && model.status !== 'complete' && model.status !== 'stopped'
  const Icon = warn ? CircleAlertIcon : RepeatIcon
  return (
    <section
      aria-label="Automatic continuation"
      data-auto-continue={model.status}
      className="mb-6 min-w-0 rounded-lg border border-border bg-card px-4 py-3.5"
    >
      <h3 className="flex items-center gap-2 text-[0.95rem] leading-snug font-semibold">
        <Icon
          aria-hidden
          className={cn('size-4 shrink-0', warn ? 'text-warning' : 'text-primary')}
        />
        {model.label}
      </h3>
      <p className="mt-1 max-w-prose text-[0.82rem] leading-snug text-muted-foreground">
        {model.detail}
      </p>
      <dl className="m-0 mt-3 grid grid-cols-2 gap-x-4 gap-y-2.5 text-[0.86rem]">
        <div className="min-w-0">
          <dt className="text-eyebrow text-muted-foreground">Reported use</dt>
          <dd className="tnum mt-1 truncate">
            {model.used}
            {model.spendKnown ? '' : ' (not reported)'}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-eyebrow text-muted-foreground">Total budget</dt>
          <dd className="tnum mt-1 truncate">{model.max} tokens</dd>
        </div>
      </dl>
      <p className="mt-3 max-w-prose text-[0.78rem] leading-snug text-muted-foreground">
        The budget is a stop threshold on tokens the provider reports, not a billing guarantee.
        {model.spendKnown ? '' : ' Some usage was not reported, so use may be higher than shown.'}
      </p>
    </section>
  )
}
