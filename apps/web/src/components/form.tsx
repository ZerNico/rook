import { useId } from 'react'
import type { ComponentProps, ReactNode } from 'react'
import { AlertCircleIcon } from 'lucide-react'
import { Input } from './ui/input'
import { Textarea } from './ui/textarea'
import { Button } from './ui/button'
import { Spinner } from './ui/spinner'
import { cn } from '../lib/utils'

interface FieldShellProps {
  label: string
  hint?: ReactNode
  error?: string
  className?: string
}

export function TextField({
  label,
  hint,
  error,
  className,
  ...props
}: FieldShellProps & Omit<ComponentProps<typeof Input>, 'className'>) {
  const id = useId()
  return (
    <div className={cn('space-y-1.5', className)}>
      <label htmlFor={id} className="block text-[0.82rem] font-medium">
        {label}
      </label>
      <Input
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={hint || error ? `${id}-d` : undefined}
        {...props}
      />
      <FieldNote id={`${id}-d`} hint={hint} error={error} />
    </div>
  )
}

export function AreaField({
  label,
  hint,
  error,
  className,
  ...props
}: FieldShellProps & Omit<ComponentProps<typeof Textarea>, 'className'>) {
  const id = useId()
  return (
    <div className={cn('space-y-1.5', className)}>
      <label htmlFor={id} className="block text-[0.82rem] font-medium">
        {label}
      </label>
      <Textarea
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={hint || error ? `${id}-d` : undefined}
        {...props}
      />
      <FieldNote id={`${id}-d`} hint={hint} error={error} />
    </div>
  )
}

function FieldNote({ id, hint, error }: { id: string; hint?: ReactNode; error?: string }) {
  if (error) {
    return (
      <p id={id} className="text-[0.8rem] text-destructive">
        {error}
      </p>
    )
  }
  if (hint) {
    return (
      <p id={id} className="text-[0.8rem] leading-snug text-muted-foreground">
        {hint}
      </p>
    )
  }
  return null
}

export function FormError({ children }: { children?: ReactNode }) {
  if (!children) {
    return null
  }
  return (
    <p
      role="alert"
      className="flex items-start gap-1.5 rounded-md bg-destructive/10 px-2.5 py-2 text-[0.84rem] leading-snug text-destructive"
    >
      <AlertCircleIcon aria-hidden className="mt-[2px] size-3.5 shrink-0" />
      <span className="min-w-0 break-words">{children}</span>
    </p>
  )
}

export function SubmitButton({
  pending,
  children,
  ...props
}: { pending?: boolean; children?: ReactNode } & Omit<ComponentProps<typeof Button>, 'children'>) {
  return (
    <Button type="submit" {...props} disabled={pending || props.disabled}>
      {pending && <Spinner />}
      {children}
    </Button>
  )
}
