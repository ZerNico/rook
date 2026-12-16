import { connectedHost } from '../../lib/code-host'
import { createFileRoute, Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import {
  BookOpenIcon,
  ExternalLinkIcon,
  GaugeIcon,
  KeyRoundIcon,
  LayersIcon,
  ListChecksIcon,
  LogOutIcon,
  MountainIcon,
  PaletteIcon,
  SlidersHorizontalIcon,
  UserIcon,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { PageHeader } from '../../components/shell'
import { ReviewLimits } from '../../components/review-limits'
import { RepositoryDefaults } from '../../components/repository-defaults'
import { ErrorPanel } from '../../components/route-states'
import { Chip, Sheet, SheetRow, SheetSection } from '../../components/settings-sheet'
import { Button } from '../../components/ui/button'
import { Kbd } from '../../components/ui/kbd'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import { Spinner } from '../../components/ui/spinner'
import { Switch } from '../../components/ui/switch'
import { errorMessage } from '../../lib/api'
import { setLandscape, useLandscape } from '../../lib/landscape'
import { statusQuery, useAuthMutations } from '../../lib/queries'
import { searchString } from '../../lib/search'
import { setTheme, useThemePref } from '../../lib/theme'
import type { ThemePref } from '../../lib/theme'
import { cn } from '../../lib/utils'

const SECTIONS = [
  { id: 'general', label: 'General', short: 'General', icon: SlidersHorizontalIcon },
  { id: 'defaults', label: 'Review defaults', short: 'Defaults', icon: BookOpenIcon },
  { id: 'limits', label: 'Review limits', short: 'Limits', icon: GaugeIcon },
  { id: 'account', label: 'Account', short: 'Account', icon: UserIcon },
] as const satisfies ReadonlyArray<{ id: string; label: string; short: string; icon: LucideIcon }>

export type SettingsSection = (typeof SECTIONS)[number]['id']

const isSection = (v: string | undefined): v is SettingsSection => SECTIONS.some((s) => s.id === v)

interface SettingsSearch {
  /** The section on screen. General when absent. */
  section?: SettingsSection
}

export const Route = createFileRoute('/_app/settings')({
  validateSearch: (s: unknown): SettingsSearch => {
    const section = searchString(s, 'section')
    return { section: isSection(section) && section !== 'general' ? section : undefined }
  },
  component: SettingsPage,
})

const THEMES: Array<{ value: ThemePref; label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
]

const isThemePref = (v: unknown): v is ThemePref => THEMES.some((t) => t.value === v)

function SettingsPage() {
  const status = useQuery(statusQuery)
  const section = Route.useSearch().section ?? 'general'
  const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0]

  return (
    <div className="h-full overflow-y-auto">
      <PageHeader title="Settings" />
      <div className="mx-auto w-full max-w-[1030px] px-4 pb-16 sm:px-8 lg:px-12">
        {status.isError && !status.data ? (
          <ErrorPanel error={status.error} onRetry={() => void status.refetch()} />
        ) : (
          <div className="items-start gap-10 md:grid md:grid-cols-[12.5rem_minmax(0,1fr)]">
            <SectionNav current={section} />
            <div role="region" aria-label={current.label} className="min-w-0">
              {section === 'general' && <General />}
              {section === 'defaults' && <Defaults />}
              {section === 'limits' && <Limits />}
              {section === 'account' && <Account />}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * Side navigation on wider screens. On a phone the same links sit in one row of four, like a
 * compact segmented control, above the section.
 */
function SectionNav({ current }: { current: SettingsSection }) {
  return (
    <nav aria-label="Settings sections" className="mb-6 md:sticky md:top-6 md:mb-0">
      <ul className="m-0 grid list-none grid-cols-4 gap-0.5 rounded-[11px] border border-border bg-muted p-0.5 md:flex md:flex-col md:gap-0.5 md:border-0 md:bg-transparent md:p-0">
        {SECTIONS.map(({ id, label, short, icon: Icon }) => (
          <li key={id} className="min-w-0">
            <Link
              to="/settings"
              search={id === 'general' ? {} : { section: id }}
              aria-label={label}
              aria-current={id === current ? 'page' : undefined}
              className={cn(
                'flex min-h-10 items-center justify-center gap-2.5 rounded-[9px] px-1 text-[0.8rem] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring md:min-h-9 md:justify-start md:px-3 md:text-[0.9rem]',
                id === current &&
                  'bg-card text-foreground shadow-xs md:bg-accent-soft md:text-primary md:shadow-none',
              )}
            >
              <Icon aria-hidden className="hidden size-4 shrink-0 md:block" />
              <span className="truncate md:hidden">{short}</span>
              <span className="truncate max-md:hidden">{label}</span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  )
}

function General() {
  const status = useQuery(statusQuery)
  const pref = useThemePref()
  const landscape = useLandscape()
  const host = connectedHost(status.data)
  return (
    <>
      <SheetSection title="Appearance">
        <Sheet>
          <SheetRow icon={PaletteIcon} title="Theme">
            <Select
              items={THEMES}
              value={pref}
              onValueChange={(v) => {
                if (isThemePref(v)) {
                  setTheme(v)
                }
              }}
            >
              <SelectTrigger aria-label="Theme" className="h-9 w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {THEMES.map((t) => (
                  <SelectItem key={t.value} value={t.value}>
                    {t.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SheetRow>
          <SheetRow
            icon={MountainIcon}
            title="Inbox illustration"
            description="Show the landscape above your reviews."
          >
            <Switch
              aria-label="Inbox illustration"
              checked={landscape}
              onCheckedChange={(v) => setLandscape(Boolean(v))}
            />
          </SheetRow>
        </Sheet>
        <p className="mt-2 text-[0.8rem] text-muted-foreground">
          These are saved in this browser. Press <Kbd>?</Kbd> to see keyboard shortcuts.
        </p>
      </SheetSection>

      <SheetSection title={host?.label ?? 'GitHub'}>
        <Sheet>
          <SheetRow
            icon={KeyRoundIcon}
            title={
              host ? <span className="font-mono">{host.slug}</span> : 'GitHub App not connected'
            }
            badge={host && <Chip tone="accent">Connected</Chip>}
            description={
              host ? host.identity : 'Connect an App so Rook can review your pull requests.'
            }
          >
            <Button variant="outline" size="sm" render={<Link to="/repositories" search={{}} />}>
              {host ? 'Manage repositories' : 'Connect a GitHub App'}
            </Button>
          </SheetRow>
        </Sheet>
      </SheetSection>

      <SheetSection title="Setup">
        <Sheet>
          <SheetRow
            icon={ListChecksIcon}
            title="Guided setup"
            description="Check your GitHub connection, repositories and model, one step at a time."
          >
            <Button variant="outline" size="sm" render={<Link to="/welcome" search={{}} />}>
              Run setup again
            </Button>
          </SheetRow>
        </Sheet>
      </SheetSection>
    </>
  )
}

function Defaults() {
  return (
    <SheetSection
      title="New repositories"
      description="Rook applies these once, when it first finds a repository."
    >
      <RepositoryDefaults />
      <p className="mt-3 text-[0.84rem] leading-snug text-muted-foreground">
        Repositories you already have keep their settings. Change them one at a time in{' '}
        <Link
          to="/repositories"
          search={{}}
          className="font-medium text-primary underline-offset-3 outline-none hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
        >
          Repositories
        </Link>
        .
      </p>
    </SheetSection>
  )
}

function Limits() {
  return (
    <SheetSection
      title="Review limits"
      description="Automatic limits grow with the size of the review, up to the number shown. A custom limit stays fixed."
    >
      <ReviewLimits />
    </SheetSection>
  )
}

function Account() {
  const status = useQuery(statusQuery)
  const { logout } = useAuthMutations()
  const s = status.data
  return (
    <>
      <SheetSection title="Account">
        <Sheet>
          <SheetRow
            icon={UserIcon}
            title={<span className="font-mono">{s?.username ?? 'Unknown'}</span>}
            description={
              s?.mode === 'trusted-proxy'
                ? 'Signed in through your sign-in proxy. Sign out there.'
                : 'Local administrator'
            }
          >
            {s?.mode === 'local' && (
              <Button
                variant="outline"
                size="sm"
                disabled={logout.isPending}
                onClick={() => logout.mutate()}
              >
                {logout.isPending ? <Spinner /> : <LogOutIcon data-icon="inline-start" />}
                Sign out
              </Button>
            )}
          </SheetRow>
        </Sheet>
        {logout.isError && (
          <p role="alert" className="mt-2 text-[0.84rem] text-destructive">
            {errorMessage(logout.error)}
          </p>
        )}
      </SheetSection>
      <About />
    </>
  )
}

const linkClass =
  'inline-flex min-h-8 items-center gap-1 rounded-sm text-[0.86rem] font-medium text-primary underline-offset-3 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring'

function ExternalLink({ href, children }: { href: string; children: string }) {
  return (
    <a className={linkClass} href={href} target="_blank" rel="noreferrer noopener">
      {children}
      <ExternalLinkIcon aria-hidden className="size-3.5" />
    </a>
  )
}

/** Version and project links. Nothing here contacts GitHub until a link is opened. */
function About() {
  const build = import.meta.env.ROOK_BUILD
  const origin = build?.repository ? `https://github.com/${build.repository}` : undefined
  const version = !build
    ? undefined
    : build.channel === 'release'
      ? `Rook ${build.version}`
      : `Rook ${build.version} · ${build.channel}${build.sha ? ' ' + build.sha.slice(0, 7) : ''}`
  const license = import.meta.env.DEV
    ? 'https://www.gnu.org/licenses/agpl-3.0.html'
    : '/LICENSE.txt'
  return (
    <SheetSection title="About Rook">
      <Sheet>
        <SheetRow
          icon={LayersIcon}
          title={<span className="font-mono">{version ?? 'Rook'}</span>}
          description="Self-hosted. Rook doesn't update itself."
        >
          {origin && build?.channel === 'release' && (
            <ExternalLink href={`${origin}/releases/tag/v${build.version}`}>
              Release notes
            </ExternalLink>
          )}
          {origin && (
            <ExternalLink href={`${origin}/releases/latest`}>Check for updates</ExternalLink>
          )}
        </SheetRow>
        <SheetRow icon={BookOpenIcon} title="Source code" description="Licensed under AGPL-3.0.">
          {origin && (
            <ExternalLink href={build?.sha ? `${origin}/tree/${build.sha}` : origin}>
              View source
            </ExternalLink>
          )}
          <ExternalLink href={license}>License</ExternalLink>
        </SheetRow>
      </Sheet>
    </SheetSection>
  )
}
