import { useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import type { Provider } from '@rook/core'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@ui-sdk/react/menu'
import {
  CircleCheckIcon,
  CircleXIcon,
  CpuIcon,
  EllipsisIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  StarIcon,
  Trash2Icon,
} from 'lucide-react'
import { PageBody, PageHeader } from '../../components/shell'
import { ConfirmDialog } from '../../components/confirm-dialog'
import { ProviderDialog, TestDialog } from '../../components/provider-dialogs'
import { ErrorPanel } from '../../components/route-states'
import { Chip, Sheet, SheetEmpty, SheetRow } from '../../components/settings-sheet'
import { Button } from '../../components/ui/button'
import { Skeleton } from '../../components/ui/skeleton'
import { errorMessage } from '../../lib/api'
import { useNow } from '../../lib/clock'
import { fullTime, hostOf, relativeTime } from '../../lib/format'
import { testPassed, useProviderTest } from '../../lib/provider-tests'
import { useDeleteProvider, useSetDefaultProvider } from '../../lib/queries'
import { useSnapshot } from '../../lib/use-snapshot'
import { cn } from '../../lib/utils'

export const Route = createFileRoute('/_app/providers')({
  component: ProvidersPage,
})

const menuItem =
  'flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-sm outline-none focus:bg-accent data-highlighted:bg-accent hover:bg-accent [&_svg]:size-3.5 [&_svg]:text-muted-foreground'

/**
 * The result of a test run in this tab, with its time. Nothing at all before a test: a saved
 * provider is not shown as connected or broken until Rook has actually tried it.
 */
function TestResult({ provider }: { provider: Provider }) {
  const test = useProviderTest(provider)
  // Ticks while a result is shown, so its age stays current.
  const now = useNow(Boolean(test))
  if (!test) {
    return null
  }
  const ok = testPassed(test)
  const Icon = ok ? CircleCheckIcon : CircleXIcon
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 text-[0.78rem] font-medium',
        ok ? 'text-success' : 'text-destructive',
      )}
    >
      <Icon aria-hidden className="size-3.5" />
      <span>
        {ok ? 'Test passed' : 'Test failed'}{' '}
        <time dateTime={test.at} title={fullTime(test.at)} className="font-normal">
          {relativeTime(test.at, now)}
        </time>
      </span>
    </span>
  )
}

function ProviderRow({
  provider,
  isDefault,
  onTest,
  onEdit,
  onPromote,
  onDelete,
}: {
  provider: Provider
  isDefault: boolean
  onTest: () => void
  onEdit: () => void
  onPromote: () => void
  onDelete: () => void
}) {
  const host = hostOf(provider.baseUrl)
  return (
    <SheetRow
      icon={CpuIcon}
      title={provider.name}
      badge={
        <>
          {isDefault && <Chip tone="accent">Default for reviews</Chip>}
          <TestResult provider={provider} />
        </>
      }
      description={
        <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <span className="font-mono [overflow-wrap:anywhere]">{provider.model}</span>
          <span aria-hidden>·</span>
          <span className="font-mono [overflow-wrap:anywhere]">{host}</span>
        </p>
      }
    >
      <Button variant="outline" size="sm" aria-label={`Test ${provider.name}`} onClick={onTest}>
        <PlayIcon data-icon="inline-start" />
        Test
      </Button>
      <Button variant="outline" size="sm" aria-label={`Edit ${provider.name}`} onClick={onEdit}>
        <PencilIcon data-icon="inline-start" />
        Edit
      </Button>
      <Menu>
        <MenuTrigger
          aria-label={`More actions for ${provider.name}`}
          className="grid size-8 cursor-pointer place-items-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-sm:size-9"
        >
          <EllipsisIcon aria-hidden className="size-4" />
        </MenuTrigger>
        <MenuContent
          align="end"
          sideOffset={6}
          className="z-50 w-52 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg outline-none"
        >
          {!isDefault && (
            <>
              <MenuItem value="default" className={menuItem} onSelect={onPromote}>
                <StarIcon aria-hidden />
                Make default
              </MenuItem>
              <MenuSeparator className="my-1 h-px bg-border" />
            </>
          )}
          <MenuItem
            value="delete"
            className={cn(menuItem, 'text-destructive [&_svg]:text-destructive')}
            onSelect={onDelete}
          >
            <Trash2Icon aria-hidden />
            Delete
          </MenuItem>
        </MenuContent>
      </Menu>
    </SheetRow>
  )
}

function ProvidersPage() {
  const snapshot = useSnapshot()
  const [editing, setEditing] = useState<Provider | 'new' | null>(null)
  const [testing, setTesting] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<Provider | null>(null)
  const [promoting, setPromoting] = useState<Provider | null>(null)
  const del = useDeleteProvider()
  const setDefault = useSetDefaultProvider()
  const providers = snapshot.data?.providers ?? []
  // The server returns the automation default first.
  const current = providers[0]

  return (
    <div className="h-full overflow-y-auto">
      <PageHeader
        title="Providers"
        description="The OpenAI-compatible models Rook reviews with. Your code only goes to endpoints you add here."
        actions={
          <Button className="max-sm:h-11 max-sm:w-full" onClick={() => setEditing('new')}>
            <PlusIcon data-icon="inline-start" />
            Add provider
          </Button>
        }
      />
      <PageBody>
        {snapshot.isPending ? (
          <Skeleton className="h-32 w-full rounded-[13px]" />
        ) : snapshot.isError && !snapshot.data ? (
          <ErrorPanel error={snapshot.error} onRetry={() => void snapshot.refetch()} />
        ) : providers.length === 0 ? (
          <SheetEmpty icon={CpuIcon} title="No providers yet">
            Add an OpenAI-compatible endpoint to start reviewing.
          </SheetEmpty>
        ) : (
          <>
            <Sheet aria-label="Providers">
              {providers.map((p, i) => (
                <ProviderRow
                  key={p.id}
                  provider={p}
                  isDefault={i === 0}
                  onTest={() => setTesting(p.id)}
                  onEdit={() => setEditing(p)}
                  onPromote={() => setPromoting(p)}
                  onDelete={() => setDeleting(p)}
                />
              ))}
            </Sheet>
            <p className="mt-3 text-[0.84rem] leading-snug text-muted-foreground">
              {providers.length > 1
                ? 'Automatic reviews use the default provider. When you start a review yourself, you can pick any of them. '
                : ''}
              Rook sends selected code only to the provider that runs a review. A test sends short
              sample prompts, never your code.
            </p>
          </>
        )}
      </PageBody>

      <ProviderDialog
        key={editing === 'new' ? 'new' : (editing?.id ?? 'none')}
        target={editing}
        onClose={() => setEditing(null)}
      />
      <TestDialog
        provider={providers.find((p) => p.id === testing) ?? null}
        onClose={() => setTesting(null)}
      />
      <ConfirmDialog
        open={promoting !== null}
        onOpenChange={(o) => {
          if (!o) {
            setPromoting(null)
            setDefault.reset()
          }
        }}
        title={promoting ? `Make ${promoting.name} the default?` : 'Make this the default?'}
        description={
          promoting && (
            <>
              Automatic reviews will send selected code to{' '}
              <span className="font-mono font-medium text-foreground">
                {hostOf(promoting.baseUrl)}
              </span>{' '}
              using <span className="font-mono text-foreground">{promoting.model}</span>
              {current && (
                <>
                  , instead of{' '}
                  <span className="font-mono text-foreground">{hostOf(current.baseUrl)}</span>
                </>
              )}
              . You can still pick any provider for a manual review.
            </>
          )
        }
        confirmLabel="Make default"
        pending={setDefault.isPending}
        error={setDefault.isError ? errorMessage(setDefault.error) : undefined}
        onConfirm={() =>
          promoting && setDefault.mutate(promoting.id, { onSuccess: () => setPromoting(null) })
        }
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(o) => {
          if (!o) {
            setDeleting(null)
            del.reset()
          }
        }}
        title="Delete this provider?"
        description={
          <>
            <span className="font-medium text-foreground">{deleting?.name}</span> and its saved API
            key will be removed. Past reviews stay as they are.
          </>
        }
        confirmLabel="Delete"
        destructive
        pending={del.isPending}
        error={del.isError ? errorMessage(del.error) : undefined}
        onConfirm={() =>
          deleting && del.mutate(deleting.id, { onSuccess: () => setDeleting(null) })
        }
      />
    </div>
  )
}
