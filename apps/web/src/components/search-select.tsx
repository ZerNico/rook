import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxItemIndicator,
  ComboboxLabel,
  ComboboxList,
  ComboboxTrigger,
} from '@ui-sdk/react/combobox'
import { CheckIcon, ChevronDownIcon, SearchIcon } from 'lucide-react'
import type { Option } from './select-field'
import { cn } from '../lib/utils'

/**
 * A labelled single choice you can type to narrow, for lists that grow, like repositories.
 * Closing without choosing keeps the current value.
 */
export function SearchSelect({
  label,
  value,
  onValueChange,
  options,
  placeholder,
  empty = 'Nothing matches.',
  className,
}: {
  label: string
  value: string | undefined
  onValueChange: (value: string) => void
  options: ReadonlyArray<Option>
  placeholder?: string
  empty?: string
  className?: string
}) {
  return (
    <Combobox<string>
      value={value ?? null}
      onValueChange={(next) => {
        if (typeof next === 'string') {
          onValueChange(next)
        }
      }}
      autoHighlight="selected"
    >
      <div className={cn('space-y-1.5', className)}>
        <ComboboxLabel className="block text-[0.82rem] font-medium">{label}</ComboboxLabel>
        <div className="relative">
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <ComboboxInput
            placeholder={placeholder}
            autoComplete="off"
            spellCheck={false}
            className="h-10 w-full min-w-0 rounded-lg border border-input bg-well pr-10 pl-8 text-base transition-colors outline-none placeholder:text-muted-foreground hover:border-muted-foreground/60 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 sm:text-sm"
          />
          <ComboboxTrigger
            aria-label={`Show all ${label.toLowerCase()} options`}
            className="absolute top-1/2 right-1 grid size-8 -translate-y-1/2 cursor-pointer place-items-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronDownIcon aria-hidden className="size-4" />
          </ComboboxTrigger>
        </div>
      </div>
      <ComboboxContent
        sideOffset={4}
        className="z-50 max-h-[min(18rem,var(--available-height))] w-(--anchor-width) overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10"
      >
        <ComboboxEmpty className="text-[0.86rem] text-muted-foreground data-empty:px-2.5 data-empty:py-3">
          {empty}
        </ComboboxEmpty>
        <ComboboxList>
          {options.map((o) => (
            <ComboboxItem
              key={o.value}
              value={o.value}
              label={o.label}
              className="flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-sm outline-none data-highlighted:bg-accent"
            >
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{o.label}</span>
              <ComboboxItemIndicator className="shrink-0 text-primary">
                <CheckIcon aria-hidden className="size-4" />
              </ComboboxItemIndicator>
            </ComboboxItem>
          ))}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  )
}
