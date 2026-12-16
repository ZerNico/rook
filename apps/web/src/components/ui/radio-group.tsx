'use client'

import type { ComponentProps, ReactNode } from 'react'
import { Radio, RadioGroup as RadioGroupPrimitive } from '@ui-sdk/react/radio'
import { cn } from 'cn'

function RadioGroup<T extends string>({
  className,
  ...props
}: ComponentProps<typeof RadioGroupPrimitive<T>>) {
  return <RadioGroupPrimitive className={cn('grid gap-2', className)} {...props} />
}

/** A selectable card with a title and a short description, one stop in its group. */
function RadioCard({
  className,
  title,
  description,
  ...props
}: Omit<ComponentProps<typeof Radio>, 'children' | 'title'> & {
  title: ReactNode
  description?: ReactNode
}) {
  return (
    <Radio
      className={cn(
        'flex min-w-0 cursor-pointer flex-col items-start gap-0.5 rounded-lg border border-border bg-card px-3 py-2.5 text-left transition-colors outline-none hover:border-muted-foreground/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 data-checked:border-primary data-checked:shadow-[0_0_0_1px_var(--primary)] data-disabled:cursor-not-allowed data-disabled:opacity-50',
        className,
      )}
      {...props}
    >
      <span className="text-sm font-medium text-foreground">{title}</span>
      {description && (
        <span className="text-[0.82rem] leading-snug text-muted-foreground">{description}</span>
      )}
    </Radio>
  )
}

export { RadioGroup, RadioCard }
