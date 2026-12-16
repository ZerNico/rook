import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { ArrowLeftIcon, CheckIcon } from 'lucide-react'
import { Button } from './ui/button'
import { SETUP_STEPS } from '../lib/setup'
import type { SetupStep } from '../lib/setup'
import { cn } from '../lib/utils'

/** Four numbered steps. Finished ones come from server state, the current one from the address. */
export function StepProgress({
  current,
  finished,
}: {
  current: SetupStep
  finished: Record<SetupStep, boolean>
}) {
  return (
    <ol aria-label="Setup steps" className="m-0 flex list-none items-center gap-2 p-0">
      {SETUP_STEPS.map((step, i) => {
        const active = step.id === current
        const done = !active && finished[step.id]
        return (
          <li
            key={step.id}
            aria-current={active ? 'step' : undefined}
            className={cn(
              'flex min-w-0 items-center gap-2 text-[0.78rem]',
              i < SETUP_STEPS.length - 1 && 'flex-1',
              active ? 'font-medium text-foreground' : 'text-muted-foreground',
            )}
          >
            <span
              aria-hidden
              className={cn(
                'grid size-5 shrink-0 place-items-center rounded-full border text-[0.68rem] font-medium tabular-nums',
                active
                  ? 'border-primary bg-primary text-primary-foreground'
                  : done
                    ? 'border-success/40 bg-success/15 text-success'
                    : 'border-border',
              )}
            >
              {done ? <CheckIcon className="size-3" strokeWidth={2.5} /> : i + 1}
            </span>
            <span className={cn('whitespace-nowrap', !active && 'max-[419px]:sr-only')}>
              {step.label}
              {done && <span className="sr-only">, done</span>}
            </span>
            {i < SETUP_STEPS.length - 1 && (
              <span aria-hidden className="h-px min-w-3 flex-1 bg-border" />
            )}
          </li>
        )
      })}
    </ol>
  )
}

/**
 * One wizard step in a card: progress, heading, content and a footer that stays in the same
 * place on every step. The heading takes focus when the step changes, not on first load.
 */
export function StepFrame({
  step,
  finished,
  title,
  lead,
  focus,
  footer,
  children,
}: {
  step: SetupStep
  finished: Record<SetupStep, boolean>
  title: string
  lead?: ReactNode
  focus?: boolean
  footer: ReactNode
  children?: ReactNode
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  // Only when this step appears, not when a later render changes the prop.
  const focusOnMount = useRef(focus)
  useEffect(() => {
    if (focusOnMount.current) {
      heading.current?.focus()
    }
  }, [])
  return (
    <section
      aria-labelledby="setup-title"
      className="flex flex-col rounded-[13px] border border-border bg-card"
    >
      <div className="px-4 pt-5 pb-6 sm:px-7 sm:pt-7">
        <StepProgress current={step} finished={finished} />
        <h1
          id="setup-title"
          ref={heading}
          tabIndex={-1}
          className="mt-7 text-[1.4rem] leading-tight font-semibold tracking-[-0.02em] outline-none"
        >
          {title}
        </h1>
        {lead && (
          <p className="mt-1.5 text-sm leading-relaxed text-pretty text-muted-foreground">{lead}</p>
        )}
        {children && <div className="mt-5 flex flex-col gap-5">{children}</div>}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-3 sm:px-7">
        {footer}
      </div>
    </section>
  )
}

/** Back on the left, the way forward on the right, always in the same spot. */
export function StepFooter({ onBack, children }: { onBack?: () => void; children: ReactNode }) {
  return (
    <>
      {onBack && (
        <Button variant="ghost" className="-ml-2 h-10 sm:h-9" onClick={onBack}>
          <ArrowLeftIcon data-icon="inline-start" />
          Back
        </Button>
      )}
      <div className="ml-auto flex flex-wrap items-center justify-end gap-2">{children}</div>
    </>
  )
}

/** A quiet success line, for a connection that already exists. */
export function Connected({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-center gap-2 rounded-lg bg-success/10 px-3 py-2 text-sm">
      <span aria-hidden className="size-2 shrink-0 rounded-full bg-success" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </p>
  )
}
