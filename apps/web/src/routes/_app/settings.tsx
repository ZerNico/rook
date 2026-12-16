import { connectedHost } from '../../lib/code-host'
import { createFileRoute, Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import {
  KeyRoundIcon,
  ListChecksIcon,
  LogOutIcon,
  MountainIcon,
  PaletteIcon,
  UserIcon,
} from 'lucide-react'
import { PageBody, PageHeader } from '../../components/shell'
import { ReviewLimits } from '../../components/review-limits'
import { RepositoryDefaults } from '../../components/repository-defaults'
import { ErrorPanel } from '../../components/route-states'
import { Sheet, SheetRow, SheetSection } from '../../components/settings-sheet'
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
import { setTheme, useThemePref } from '../../lib/theme'
import type { ThemePref } from '../../lib/theme'

export const Route = createFileRoute('/_app/settings')({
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
  const pref = useThemePref()
  const landscape = useLandscape()
  const { logout } = useAuthMutations()
  const s = status.data
  const host = connectedHost(s)

  return (
    <div className="h-full overflow-y-auto">
      <PageHeader title="Settings" />
      <PageBody>
        {status.isError && !s ? (
          <ErrorPanel error={status.error} onRetry={() => void status.refetch()} />
        ) : (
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
                  title="Landscape"
                  description="Show the illustration above the review inbox."
                >
                  <Switch
                    aria-label="Landscape"
                    checked={landscape}
                    onCheckedChange={(v) => setLandscape(Boolean(v))}
                  />
                </SheetRow>
              </Sheet>
              <p className="mt-2 text-[0.8rem] text-muted-foreground">
                These are saved in this browser. Press <Kbd>?</Kbd> to see keyboard shortcuts.
              </p>
            </SheetSection>

            <SheetSection title="Review limits">
              <ReviewLimits />
            </SheetSection>

            <SheetSection
              title="New repositories"
              description="Used once, when Rook first finds a repository. Repositories you already have keep their settings."
            >
              <RepositoryDefaults />
            </SheetSection>

            <SheetSection title={host?.label ?? 'GitHub'}>
              <Sheet>
                <SheetRow
                  icon={KeyRoundIcon}
                  title={
                    host
                      ? host.github
                        ? 'GitHub App connected'
                        : 'Code host connected'
                      : 'GitHub App not connected'
                  }
                  description={
                    host ? (
                      <>
                        <span className="font-mono">{host.slug}</span> · {host.identity}
                      </>
                    ) : (
                      'Connect an App so Rook can review your pull requests.'
                    )
                  }
                >
                  <Button
                    variant="outline"
                    size="sm"
                    render={<Link to="/repositories" search={{}} />}
                  >
                    {host ? 'Manage repositories' : 'Connect a GitHub App'}
                  </Button>
                </SheetRow>
                <SheetRow
                  icon={ListChecksIcon}
                  title="Setup"
                  description="GitHub, repositories and a model, one step at a time."
                >
                  <Button variant="outline" size="sm" render={<Link to="/welcome" search={{}} />}>
                    Run setup again
                  </Button>
                </SheetRow>
              </Sheet>
            </SheetSection>

            <SheetSection title="Account">
              <Sheet>
                <SheetRow
                  icon={UserIcon}
                  title={<span className="font-mono">{s?.username ?? '–'}</span>}
                  description={
                    s?.mode === 'trusted-proxy'
                      ? 'Signed in through your authentication proxy. Sign out there.'
                      : 'Local administrator account'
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
            <BuildInfo />
          </>
        )}
      </PageBody>
    </div>
  )
}

function BuildInfo() {
  const build = import.meta.env.ROOK_BUILD
  if (!build) {
    return null
  }
  const origin = build.repository ? `https://github.com/${build.repository}` : undefined
  const label =
    build.channel === 'release'
      ? `v${build.version}`
      : `v${build.version} · ${build.channel}${build.sha ? ' ' + build.sha.slice(0, 7) : ''}`
  return (
    <footer className="mt-8 flex flex-wrap items-baseline gap-x-4 gap-y-2 text-[.82rem] text-muted-foreground">
      <span>
        Rook <span className="font-mono">{label}</span>
      </span>
      <a
        className="hover:underline"
        href={import.meta.env.DEV ? 'https://www.gnu.org/licenses/agpl-3.0.html' : '/LICENSE.txt'}
        target="_blank"
        rel="noreferrer"
      >
        AGPL-3.0
      </a>
      {origin && (
        <>
          <a
            className="hover:underline"
            href={build.sha ? `${origin}/tree/${build.sha}` : origin}
            target="_blank"
            rel="noreferrer"
          >
            Source code
          </a>
          {build.channel === 'release' && (
            <a
              className="hover:underline"
              href={`${origin}/releases/tag/v${build.version}`}
              target="_blank"
              rel="noreferrer"
            >
              Release notes
            </a>
          )}
          <a
            className="text-primary hover:underline"
            href={`${origin}/releases/latest`}
            target="_blank"
            rel="noreferrer"
          >
            Check for updates ↗
          </a>
        </>
      )}
    </footer>
  )
}
