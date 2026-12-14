import { useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import type { Provider } from '@rook/core'
import {
  CheckIcon,
  CpuIcon,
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
import { formatCount, hostOf } from '../../lib/format'
import { SOURCE_LABEL, providerLimits } from '../../lib/model-limits'
import { useDeleteProvider, useSetDefaultProvider } from '../../lib/queries'
import { useSnapshot } from '../../lib/use-snapshot'

export const Route = createFileRoute('/_app/providers')({
  component: ProvidersPage,
})

/** Model, endpoint host and context window: what tells two providers apart at a glance. */
function ProviderSummary({ provider }: { provider: Provider }) {
  const limits = providerLimits(provider)
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
      <span className="font-mono">{provider.model}</span>
      <span className="font-mono">{hostOf(provider.baseUrl)}</span>
      <span className="tnum">
        {formatCount(limits.contextWindowTokens)} context · {SOURCE_LABEL[limits.source]}
      </span>
      {!provider.hasKey && <span>No key</span>}
    </p>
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
          <Button onClick={() => setEditing('new')}>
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
          <Sheet aria-label="Providers">
            {providers.map((p, i) => (
              <SheetRow
                key={p.id}
                icon={CpuIcon}
                title={p.name}
                badge={
                  i === 0 && (
                    <Chip tone="accent">
                      <CheckIcon aria-hidden />
                      Default
                    </Chip>
                  )
                }
                description={<ProviderSummary provider={p} />}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  {i > 0 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Make ${p.name} the default`}
                      onClick={() => setPromoting(p)}
                    >
                      <StarIcon data-icon="inline-start" />
                      Make default
                    </Button>
                  )}
                  <Button variant="outline" size="sm" onClick={() => setTesting(p.id)}>
                    <PlayIcon data-icon="inline-start" />
                    Test
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Edit ${p.name}`}
                    onClick={() => setEditing(p)}
                  >
                    <PencilIcon aria-hidden className="size-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Delete ${p.name}`}
                    className="hover:text-destructive"
                    onClick={() => setDeleting(p)}
                  >
                    <Trash2Icon aria-hidden className="size-4" />
                  </Button>
                </div>
              </SheetRow>
            ))}
          </Sheet>
        )}
        {providers.length > 1 && (
          <p className="mt-3 text-[0.8rem] text-muted-foreground">
            Automatic reviews use the default provider.
          </p>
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
