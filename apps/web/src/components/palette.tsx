import { useMemo } from 'react'
import { useNavigate } from '@tanstack/react-router'
import {
  CommandIcon,
  CpuIcon,
  GitBranchIcon,
  KeyboardIcon,
  ListChecksIcon,
  MonitorIcon,
  PlusIcon,
  SettingsIcon,
} from 'lucide-react'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@ui-sdk/react/command'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'
import { Kbd } from './ui/kbd'
import { cycleTheme } from '../lib/theme'
import { inboxReviews } from '../lib/series'
import { useSnapshot } from '../lib/use-snapshot'
import { cn } from '../lib/utils'

export const SHORTCUTS: Array<[string, string]> = [
  [globalThis.navigator?.platform?.includes('Mac') ? '⌘ K' : 'Ctrl K', 'Open the command palette'],
  ['N', 'New review'],
  ['/', 'Search reviews'],
  ['J / K', 'Next / previous review'],
  ['Z', 'Toggle review focus mode'],
  ['[ / ]', 'Previous / next finding in Findings or Diff'],
  ['F', 'Find a file in a large diff'],
  ['{ / }', 'Previous / next file in a large diff'],
  ['?', 'Show shortcuts'],
]

const itemClass =
  'flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-[0.88rem] outline-none select-none data-highlighted:bg-accent data-selected:bg-accent [&_svg]:size-4 [&_svg]:text-muted-foreground'

export function CommandPalette({
  open,
  onOpenChange,
  onShortcuts,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onShortcuts: () => void
}) {
  const navigate = useNavigate()
  const { data } = useSnapshot()
  const reviews = useMemo(() => inboxReviews(data?.reviews ?? []).slice(0, 25), [data])

  const run = (value: string) => {
    onOpenChange(false)
    if (value === 'go:reviews') {
      void navigate({ to: '/reviews', search: {} })
    } else if (value === 'go:new') {
      void navigate({ to: '/new', search: {} })
    } else if (value === 'go:repositories') {
      void navigate({ to: '/repositories', search: {} })
    } else if (value === 'go:providers') {
      void navigate({ to: '/providers', search: {} })
    } else if (value === 'go:settings') {
      void navigate({ to: '/settings', search: {} })
    } else if (value === 'theme') {
      cycleTheme()
    } else if (value === 'shortcuts') {
      onShortcuts()
    } else if (value.startsWith('review:')) {
      void navigate({ to: '/reviews/$id', params: { id: value.slice(7) }, search: {} })
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="top-[18%] max-h-[70dvh] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">
          Jump to a review or page, or run an action.
        </DialogDescription>
        <Command onAction={run} className="flex max-h-[70dvh] flex-col">
          <CommandInput
            aria-label="Search commands and reviews"
            placeholder="Jump to a review or run a command…"
            className="h-11 w-full border-b border-border bg-transparent px-3.5 text-[0.92rem] outline-none placeholder:text-muted-foreground"
          />
          <CommandEmpty className="px-4 py-6 text-center text-[0.85rem] text-muted-foreground">
            Nothing matches.
          </CommandEmpty>
          <CommandList className="min-h-0 flex-1 overflow-y-auto p-1.5">
            <CommandGroup>
              <Label>Go to</Label>
              <CommandItem value="go:new" keywords={['preview', 'start']} className={itemClass}>
                <PlusIcon aria-hidden /> New review
              </CommandItem>
              <CommandItem value="go:reviews" className={itemClass}>
                <ListChecksIcon aria-hidden /> Reviews
              </CommandItem>
              <CommandItem
                value="go:repositories"
                keywords={['github', 'repos']}
                className={itemClass}
              >
                <GitBranchIcon aria-hidden /> Repositories
              </CommandItem>
              <CommandItem
                value="go:providers"
                keywords={['model', 'endpoint']}
                className={itemClass}
              >
                <CpuIcon aria-hidden /> Providers
              </CommandItem>
              <CommandItem
                value="go:settings"
                keywords={['account', 'github app']}
                className={itemClass}
              >
                <SettingsIcon aria-hidden /> Settings
              </CommandItem>
            </CommandGroup>
            <CommandGroup>
              <Label>Actions</Label>
              <CommandItem
                value="theme"
                keywords={['dark', 'light', 'appearance']}
                className={itemClass}
              >
                <MonitorIcon aria-hidden /> Switch theme
              </CommandItem>
              <CommandItem
                value="shortcuts"
                keywords={['keys', 'hotkeys', 'help']}
                className={itemClass}
              >
                <KeyboardIcon aria-hidden /> Keyboard shortcuts
              </CommandItem>
            </CommandGroup>
            {reviews.length > 0 && (
              <CommandGroup>
                <Label>Reviews</Label>
                {reviews.map((r) => (
                  <CommandItem
                    key={r.id}
                    value={`review:${r.id}`}
                    keywords={[r.pr.title, r.repo, String(r.pr.number), r.pr.author]}
                    className={itemClass}
                  >
                    <span className="min-w-0 flex-1 truncate">{r.pr.title}</span>
                    <span className="shrink-0 font-mono text-[0.72rem] text-muted-foreground">
                      {r.repo.split('/').pop()}#{r.pr.number}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  )
}

function Label({ children }: { children: string }) {
  return <div className="px-2 pt-2 pb-1 text-eyebrow text-muted-foreground/80">{children}</div>
}

export function ShortcutsDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (o: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogTitle className="flex items-center gap-2 text-lg font-semibold tracking-tight leading-none">
          <CommandIcon aria-hidden className="size-4" /> Shortcuts
        </DialogTitle>
        <DialogDescription className="sr-only">
          Keyboard shortcuts available in Rook.
        </DialogDescription>
        <dl className="m-0 space-y-2">
          {SHORTCUTS.map(([k, d]) => (
            <div key={k} className={cn('flex items-center justify-between gap-4 text-[0.88rem]')}>
              <dt className="text-muted-foreground">{d}</dt>
              <dd className="m-0 flex gap-1">
                {k.split(' ').map((part, i) => (
                  <Kbd key={i}>{part}</Kbd>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  )
}
