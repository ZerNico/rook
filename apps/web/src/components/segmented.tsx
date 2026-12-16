import { useId } from 'react'
import type { ReactNode } from 'react'
import { cn } from '../lib/utils'

export interface Segment<T extends string> {
  value: T
  label: ReactNode
}

/**
 * A small single choice drawn as joined buttons. Native radios underneath, so arrow keys, Tab and
 * screen readers treat it as one group with a name.
 */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  className,
}: {
  /** The group's accessible name. Not shown. */
  label: string
  value: T
  options: ReadonlyArray<Segment<T>>
  onChange: (value: T) => void
  disabled?: boolean
  className?: string
}) {
  const name = useId()
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={cn(
        'inline-flex max-w-full rounded-lg border border-border bg-muted p-0.5 text-[0.84rem]',
        disabled && 'opacity-60',
        className,
      )}
    >
      {options.map((o) => (
        <label
          key={o.value}
          className={cn(
            'relative flex min-h-9 flex-1 cursor-pointer items-center justify-center rounded-md px-3 text-center whitespace-nowrap text-muted-foreground has-[:checked]:bg-card has-[:checked]:font-medium has-[:checked]:text-foreground has-[:checked]:shadow-xs has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring sm:min-h-8',
            disabled && 'cursor-not-allowed',
          )}
        >
          <input
            type="radio"
            name={name}
            value={o.value}
            checked={o.value === value}
            disabled={disabled}
            onChange={() => onChange(o.value)}
            className="sr-only"
          />
          {o.label}
        </label>
      ))}
    </div>
  )
}
