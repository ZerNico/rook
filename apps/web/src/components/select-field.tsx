import { useId } from 'react'
import type { ReactNode } from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { cn } from '../lib/utils'

export interface Option {
  value: string
  label: string
  description?: string
}

/** A labelled single-select built on UI SDK Select. */
export function SelectField({
  label,
  value,
  onValueChange,
  options,
  placeholder,
  hint,
  disabled,
  className,
}: {
  label: string
  value: string | undefined
  onValueChange: (v: string) => void
  options: Array<Option>
  placeholder?: string
  hint?: ReactNode
  disabled?: boolean
  className?: string
}) {
  const id = useId()
  return (
    <div className={cn('space-y-1.5', className)}>
      <label id={id} className="block text-[0.82rem] font-medium">
        {label}
      </label>
      <Select
        items={options.map((o) => ({ value: o.value, label: o.label }))}
        value={value ?? null}
        onValueChange={(v) => {
          if (typeof v === 'string') {
            onValueChange(v)
          }
        }}
        placeholder={placeholder}
        disabled={disabled}
      >
        <SelectTrigger aria-labelledby={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {hint && <p className="text-[0.8rem] leading-snug text-muted-foreground">{hint}</p>}
    </div>
  )
}
