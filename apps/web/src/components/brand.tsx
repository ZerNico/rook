import { cn } from '../lib/utils'

/**
 * Perch: a pixel corvid with a tower crown, shared with the browser icon.
 */
export function RookMark({ className, title }: { className?: string; title?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      className={cn('size-5 shrink-0', className)}
      fill="currentColor"
    >
      <use
        href="/rook.svg#perch"
        className="text-[#6341bc] [--beak:#c06b25] dark:text-[#c0afff] dark:[--beak:#ffca91]"
      />
    </svg>
  )
}

export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-2', className)}>
      <RookMark className="size-[1.65em]" />
      <span className="text-[1.2em] leading-none font-semibold tracking-[-0.045em]">Rook</span>
    </span>
  )
}
