import type { ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { ArrowUpRightIcon } from 'lucide-react'
import { Wordmark } from './brand'
import { ThemeButton } from './theme-button'

export function AuthShell({
  title,
  lead,
  children,
}: {
  title: string
  lead: string
  children: ReactNode
}) {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center bg-sidebar px-4 py-10">
      <div className="w-full max-w-[27rem]">
        <div className="mb-5 flex items-center justify-between px-1">
          <Wordmark className="text-lg" />
          <ThemeButton />
        </div>
        <div className="rounded-2xl border border-border bg-card p-5 shadow-xs sm:p-7">
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          <p className="mt-1 mb-6 text-sm leading-relaxed text-muted-foreground">{lead}</p>
          {children}
        </div>
        <div className="mt-5 text-center">
          <Link
            to="/demo"
            className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
          >
            Explore the demo <ArrowUpRightIcon className="size-3.5" aria-hidden />
          </Link>
        </div>
      </div>
    </main>
  )
}
