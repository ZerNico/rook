import type { ReactNode } from 'react'
import { ChevronRightIcon } from 'lucide-react'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible'
import { cn } from '../lib/utils'

/** A quiet labelled section that can be folded away. Used for secondary review detail. */
export function Disclosure({
  title,
  count,
  defaultOpen,
  open,
  onOpenChange,
  children,
  className,
}: {
  title: string
  count?: number
  defaultOpen?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  children: ReactNode
  className?: string
}) {
  const controlled = open === undefined ? {} : { open, onOpenChange: onOpenChange ?? (() => {}) }
  return (
    <Collapsible
      defaultOpen={defaultOpen}
      className={cn('border-t border-border', className)}
      {...controlled}
    >
      <CollapsibleTrigger className="group flex w-full items-center gap-1.5 py-2 text-left text-eyebrow text-muted-foreground uppercase outline-none hover:text-foreground focus-visible:text-foreground">
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 transition-transform group-aria-expanded:rotate-90"
        />
        <span>{title}</span>
        {count !== undefined && <span className="tnum text-muted-foreground/70">{count}</span>}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="pb-3 pl-5">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  )
}
