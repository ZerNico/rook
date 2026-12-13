import type { ComponentProps, ComponentType, ReactNode } from 'react'
import { cn } from '../lib/utils'

/** A titled group of rows inside a rounded card, used by the Repositories, Providers and Settings pages. */
export function SheetSection({
  title,
  description,
  children,
  className,
}: {
  title?: string
  description?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section className={cn('mt-8 first:mt-0', className)}>
      {title && (
        <h2 className="mb-3 text-[1rem] leading-tight font-semibold tracking-[-0.02em]">{title}</h2>
      )}
      {description && (
        <p className="-mt-1.5 mb-3 text-[0.86rem] leading-snug text-muted-foreground">
          {description}
        </p>
      )}
      {children}
    </section>
  )
}

/** The card around a list of rows. Rows are divided by hairlines. */
export function Sheet({
  children,
  className,
  ...props
}: { children: ReactNode; className?: string } & Omit<
  ComponentProps<'ul'>,
  'children' | 'className'
>) {
  return (
    <ul
      className={cn(
        'm-0 list-none divide-y divide-border overflow-hidden rounded-[13px] border border-border bg-card p-0',
        className,
      )}
      {...props}
    >
      {children}
    </ul>
  )
}

/** A card for free-form content that is not a list of rows. */
export function SheetCard({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        'overflow-hidden rounded-[13px] border border-border bg-card px-5 py-5 sm:px-[22px]',
        className,
      )}
    >
      {children}
    </div>
  )
}

/** The tinted square that carries a row's icon. */
export function RowBadge({
  icon: Icon,
  className,
}: {
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>
  className?: string
}) {
  return (
    <span
      aria-hidden
      className={cn(
        'grid size-9 shrink-0 place-items-center rounded-[9px] bg-accent-soft text-primary max-sm:hidden',
        className,
      )}
    >
      <Icon aria-hidden className="size-[18px]" />
    </span>
  )
}

/**
 * One row: icon badge, title and description on the left, controls on the right. Controls wrap
 * under the text on narrow screens.
 */
export function SheetRow({
  icon,
  title,
  badge,
  description,
  children,
  className,
}: {
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>
  title: ReactNode
  /** Small status shown after the title. */
  badge?: ReactNode
  description?: ReactNode
  /** Controls, aligned to the end. */
  children?: ReactNode
  className?: string
}) {
  return (
    <li
      className={cn(
        'flex flex-wrap items-center gap-x-3.5 gap-y-3 px-3.5 py-3.5 sm:px-[22px] sm:py-[18px]',
        className,
      )}
    >
      <RowBadge icon={icon} />
      <div className="min-w-0 flex-1 basis-56">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="min-w-0 truncate text-[0.95rem] leading-snug font-medium">{title}</span>
          {badge}
        </div>
        {description && (
          <div className="mt-0.5 text-[0.84rem] leading-snug text-muted-foreground">
            {description}
          </div>
        )}
      </div>
      {children && (
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2.5">{children}</div>
      )}
    </li>
  )
}

/** A quiet pill for state that sits next to a title. */
export function Chip({
  children,
  tone = 'muted',
  className,
}: {
  children: ReactNode
  tone?: 'muted' | 'accent'
  className?: string
}) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-px text-[0.76rem] leading-[1.45] font-medium [&_svg]:size-3',
        tone === 'accent' ? 'bg-accent-soft text-primary' : 'bg-muted text-muted-foreground',
        className,
      )}
    >
      {children}
    </span>
  )
}

/** A whole-page empty state inside a card. */
export function SheetEmpty({
  icon: Icon,
  title,
  children,
}: {
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>
  title: string
  children?: ReactNode
}) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-[13px] border border-border bg-card px-6 py-12 text-center">
      <span className="mb-1 grid size-10 place-items-center rounded-[10px] bg-accent-soft text-primary">
        <Icon aria-hidden className="size-5" />
      </span>
      <h2 className="text-[1rem] font-semibold tracking-[-0.02em]">{title}</h2>
      {children && (
        <div className="max-w-sm text-[0.88rem] leading-snug text-muted-foreground">{children}</div>
      )}
    </div>
  )
}
