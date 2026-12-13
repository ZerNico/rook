import type { ReactNode } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import {
  SearchIcon,
  LogOutIcon,
  MenuIcon,
  ChevronDownIcon,
  KeyboardIcon,
  LayersIcon,
  BookMarkedIcon,
  InboxIcon,
  PlusIcon,
  SettingsIcon,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { Wordmark } from './brand'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@ui-sdk/react/menu'
import { Portrait } from './review-desk'
import { StreamDot } from './connection-banner'
import { Button } from './ui/button'
import { cn } from '../lib/utils'
import { statusQuery, useAuthMutations } from '../lib/queries'
import { useMediaQuery } from '../lib/media'

type NavTo = '/reviews' | '/repositories' | '/providers' | '/settings'
interface NavItem {
  to: NavTo
  label: string
  icon: LucideIcon
}
const NAV: Array<NavItem> = [
  { to: '/reviews', label: 'Inbox', icon: InboxIcon },
  { to: '/repositories', label: 'Repositories', icon: BookMarkedIcon },
  { to: '/providers', label: 'Providers', icon: LayersIcon },
  { to: '/settings', label: 'Settings', icon: SettingsIcon },
]

const itemClass =
  'flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-sm outline-none focus:bg-accent data-highlighted:bg-accent hover:bg-accent [&_svg]:size-4 [&_svg]:text-muted-foreground'
export function TopNav({
  onOpenPalette,
  onShortcuts,
}: {
  onOpenPalette: () => void
  onShortcuts: () => void
}) {
  const { data: session } = useQuery(statusQuery)
  const navigate = useNavigate()
  const desktop = useMediaQuery('(min-width: 801px)')
  const { logout } = useAuthMutations()
  const name = session?.username || 'Account'
  return (
    <header className="shrink-0 border-b border-hair bg-sidebar pt-[env(safe-area-inset-top)]">
      <div className="rook-width flex h-[60px] items-center gap-2 min-[801px]:gap-[clamp(20px,3.7vw,65px)] lg:h-16">
        <Link
          to="/reviews"
          search={{}}
          aria-label="Rook, reviews"
          className="flex shrink-0 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Wordmark className="text-[1.2rem]" />
        </Link>
        {desktop && (
          <nav aria-label="Sections" className="flex h-full gap-[clamp(16px,2.1vw,36px)]">
            {NAV.map(({ to, label, icon: Icon }) => (
              <Link
                key={to}
                to={to}
                search={{}}
                activeOptions={{ includeSearch: false }}
                className="relative inline-flex items-center gap-2 text-[0.91rem] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[status=active]:text-primary data-[status=active]:after:absolute data-[status=active]:after:inset-x-0 data-[status=active]:after:-bottom-px data-[status=active]:after:h-0.5 data-[status=active]:after:bg-primary"
              >
                <Icon className="hidden size-[17px] min-[1010px]:block" aria-hidden />
                {label}
              </Link>
            ))}
          </nav>
        )}
        <div className="ml-auto flex items-center gap-2 sm:gap-4">
          <Button
            size="icon"
            variant="ghost"
            title="Command palette"
            aria-label="Command palette"
            className="hidden text-muted-foreground lg:flex"
            onClick={onOpenPalette}
          >
            <SearchIcon aria-hidden className="size-[18px]" />
          </Button>
          <Button
            render={<Link to="/new" search={(p) => ({ q: p.q, f: p.f })} />}
            className="h-9 text-[0.9rem] font-semibold sm:h-[36px] sm:px-3.5"
          >
            <PlusIcon aria-hidden />
            New review
          </Button>
          <Menu>
            <MenuTrigger
              aria-label={desktop ? 'Account menu' : 'Navigation menu'}
              className="relative flex h-9 min-w-8 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              {desktop ? (
                <>
                  <Portrait local name={name} className="size-8" />
                  <ChevronDownIcon className="size-3.5" aria-hidden />
                </>
              ) : (
                <MenuIcon className="size-5" aria-hidden />
              )}
              <StreamDot className="absolute -bottom-0.5 left-5 rounded-full bg-sidebar p-0.5" />
            </MenuTrigger>
            <MenuContent
              align="end"
              sideOffset={8}
              className="z-50 w-56 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg outline-none"
            >
              <div className="flex items-center gap-2 px-2.5 py-2.5 font-medium">
                <Portrait local name={name} className="size-6" />
                <span className="truncate text-sm">{name}</span>
              </div>
              <MenuSeparator className="my-1 h-px bg-border" />
              {(desktop ? [NAV[3]] : NAV).map(({ to, icon: Icon, label }) => (
                <MenuItem
                  key={to}
                  value={to}
                  className={itemClass}
                  onSelect={() => void navigate({ to, search: {} })}
                >
                  <Icon aria-hidden />
                  {label}
                </MenuItem>
              ))}
              <MenuItem value="commands" className={itemClass} onSelect={onOpenPalette}>
                <SearchIcon aria-hidden />
                Commands
              </MenuItem>
              {desktop && (
                <MenuItem value="shortcuts" className={itemClass} onSelect={onShortcuts}>
                  <KeyboardIcon aria-hidden />
                  Keyboard shortcuts
                </MenuItem>
              )}
              {session?.mode === 'local' && (
                <>
                  <MenuSeparator className="my-1 h-px bg-border" />
                  <MenuItem
                    value="logout"
                    className={itemClass}
                    disabled={logout.isPending}
                    onSelect={() => logout.mutate()}
                  >
                    <LogOutIcon aria-hidden />
                    Sign out
                  </MenuItem>
                </>
              )}
            </MenuContent>
          </Menu>
        </div>
      </div>
    </header>
  )
}

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string
  description?: ReactNode
  actions?: ReactNode
}) {
  return (
    <header className="mx-auto flex w-full max-w-[1030px] flex-wrap items-center justify-between gap-4 px-4 pt-5 pb-5 sm:px-8 sm:pt-12 sm:pb-6 lg:px-12">
      <div className="min-w-0 flex-1 basis-full sm:basis-44">
        <h1 className="text-[1.75rem] leading-tight font-semibold tracking-[-0.04em] sm:text-[2rem]">
          {title}
        </h1>
        {description && (
          <p className="mt-1 max-w-xl text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        )}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </header>
  )
}

export function PageBody({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('mx-auto w-full max-w-[1030px] px-4 pb-16 sm:px-8 lg:px-12', className)}>
      {children}
    </div>
  )
}
