import { useState } from 'react'
import type { ReactNode } from 'react'
import { useLandscape } from '../lib/landscape'
import { cn } from '../lib/utils'

export const DESK_QUERY = '(min-width: 901px)'

/** Same-origin GitHub photos only. Local accounts use their own initials,
 * never a made-up portrait. Reserve the full circle before the image arrives. */
export function Portrait({
  name,
  className,
  authorId,
  local = false,
  lazy = false,
}: {
  name: string
  className?: string
  authorId?: number
  lazy?: boolean
  local?: boolean
}) {
  const [failed, setFailed] = useState<number>()
  const photo =
    authorId !== undefined && Number.isSafeInteger(authorId) && authorId > 0 && authorId !== failed
  return (
    <span
      aria-hidden
      className={cn(
        'inline-grid size-8 shrink-0 place-items-center overflow-hidden rounded-full bg-muted text-[.7rem] font-semibold text-muted-foreground ring-1 ring-foreground/10',
        local && 'bg-accent-soft text-primary',
        className,
      )}
    >
      {photo ? (
        <img
          key={authorId}
          src={`/api/avatars/${authorId}`}
          alt=""
          loading={lazy ? 'lazy' : 'eager'}
          width={40}
          height={40}
          className="block size-full object-cover"
          onError={() => setFailed(authorId)}
        />
      ) : (
        name.slice(0, 1).toUpperCase()
      )}
    </span>
  )
}

export function ReviewDesk({
  count,
  list,
  children,
  focused = false,
  onboarding = false,
}: {
  count: number
  list?: ReactNode
  children?: ReactNode
  focused?: boolean
  onboarding?: boolean
}) {
  const landscape = useLandscape()
  const split = Boolean(list && children)
  const panel =
    'flex min-h-0 min-w-0 flex-col overflow-hidden rounded-[13px] border border-border bg-card shadow-[0_12px_40px_#00000006]'
  return (
    <div className="flex h-full min-h-0 flex-col">
      {!focused && (
        <div className={cn('relative isolate shrink-0', landscape ? 'rook-skyline' : 'py-5')}>
          <div className="rook-width flex h-full items-center gap-3">
            <h1 className="text-[1.7rem] leading-tight font-semibold tracking-[-0.045em] sm:text-[2.05rem]">
              Review inbox
            </h1>
            {!onboarding && (
              <span className="rounded-lg border border-border bg-muted px-1.5 py-0.5 font-mono text-[0.8rem] text-muted-foreground max-[430px]:hidden">
                {count}
              </span>
            )}
          </div>
        </div>
      )}
      <div
        className={cn(
          'rook-width relative grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] gap-4 pb-[max(16px,env(safe-area-inset-bottom))] sm:pb-6',
          focused && 'pt-4',
          split && 'grid-cols-[minmax(318px,37.7fr)_minmax(0,62.3fr)]',
        )}
      >
        {list && <div className={panel}>{list}</div>}
        {children && (
          <div className={onboarding ? 'min-h-0 overflow-y-auto' : panel}>{children}</div>
        )}
      </div>
    </div>
  )
}
