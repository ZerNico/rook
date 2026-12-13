import type { Phase, Severity } from '@rook/core'
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleSlashIcon,
  CircleXIcon,
  Loader2Icon,
  TriangleAlertIcon,
} from 'lucide-react'
import type { StepState } from '../lib/timeline'
import { isActive } from '../lib/review'
import { cn } from '../lib/utils'

/** One glyph vocabulary for run state, shared by the list, the timeline and the header. */
export function StepGlyph({ state, className }: { state: StepState; className?: string }) {
  const base = cn('size-4 shrink-0', className)
  switch (state) {
    case 'done':
      return <CircleCheckIcon aria-hidden className={cn(base, 'text-success')} />
    case 'active':
      return <Loader2Icon aria-hidden className={cn(base, 'animate-spin text-primary')} />
    case 'failed':
      return <CircleXIcon aria-hidden className={cn(base, 'text-destructive')} />
    case 'stopped':
      return <CircleSlashIcon aria-hidden className={cn(base, 'text-muted-foreground')} />
    default:
      return <CircleDashedIcon aria-hidden className={cn(base, 'text-muted-foreground/60')} />
  }
}

export function phaseToStep(phase: Phase): StepState {
  if (isActive(phase)) {
    return 'active'
  }
  if (phase === 'failed') {
    return 'failed'
  }
  if (phase === 'cancelled' || phase === 'superseded') {
    return 'stopped'
  }
  return 'done'
}

/** Terminal outcome glyph where "incomplete" must not look like success. */
export function OutcomeGlyph({ phase, className }: { phase: Phase; className?: string }) {
  if (phase === 'incomplete') {
    return (
      <TriangleAlertIcon aria-hidden className={cn('size-4 shrink-0 text-warning', className)} />
    )
  }
  return <StepGlyph state={phaseToStep(phase)} className={className} />
}

const SEVERITY: Record<Severity, { label: string; dot: string; text: string }> = {
  critical: { label: 'Critical', dot: 'bg-destructive', text: 'text-destructive' },
  major: { label: 'Major', dot: 'bg-warning', text: 'text-warning' },
  minor: { label: 'Minor', dot: 'bg-muted-foreground/70', text: 'text-muted-foreground' },
}

export function SeverityTag({ severity, className }: { severity: Severity; className?: string }) {
  const s = SEVERITY[severity]
  return (
    <span className={cn('inline-flex items-center gap-1.5 text-xs font-medium', s.text, className)}>
      <span aria-hidden className={cn('size-1.5 rounded-sm rotate-45', s.dot)} />
      {s.label}
    </span>
  )
}

export function Warn({ className }: { className?: string }) {
  return <CircleAlertIcon aria-hidden className={cn('size-3.5 shrink-0 text-warning', className)} />
}
