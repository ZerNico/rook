import { useState } from 'react'
import type { FormEvent } from 'react'
import type { Provider, ProviderCheck } from '@rook/core'
import { CircleCheckIcon, CircleXIcon } from 'lucide-react'
import { Tabs, TabsList, TabsTrigger, TabsContent } from './ui/tabs'
import { FormError, SubmitButton, TextField } from './form'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from './ui/dialog'
import { Spinner } from './ui/spinner'
import { errorMessage } from '../lib/api'
import { hostOf } from '../lib/format'
import {
  LIMIT_KEYS,
  LIMIT_LABEL,
  draftOf,
  effectiveLimits,
  emptyDraft,
  fieldNote,
  hasLimits,
  limitFields,
  limitsLine,
  parseDraft,
  pickLimits,
  profileChanged,
  providerLimits,
} from '../lib/model-limits'
import type { EffectiveLimits } from '../lib/model-limits'
import { recordProviderTest } from '../lib/provider-tests'
import { useSaveProvider, useTestProvider } from '../lib/queries'
import { presetFor } from '../lib/setup'
import type { PresetId } from '../lib/setup'
import { ENDPOINT_PRESETS, EndpointPresets } from './endpoint-presets'

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin
  } catch {
    return undefined
  }
}

export function validateUrl(value: string): string | undefined {
  if (!value.trim()) {
    return undefined
  }
  try {
    const u = new URL(value.trim())
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      return 'The URL must start with http:// or https://.'
    }
    if (u.username || u.password) {
      return 'Put the key in the API key field, not in the URL.'
    }
  } catch {
    return 'Enter a full URL, like https://api.example.com/v1.'
  }
  return undefined
}

export function ProviderDialog({
  target,
  onClose,
}: {
  target: Provider | 'new' | null
  onClose: () => void
}) {
  const existing = target && target !== 'new' ? target : undefined
  const save = useSaveProvider()
  const [name, setName] = useState(existing?.name ?? '')
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? '')
  const [model, setModel] = useState(existing?.model ?? '')
  const [apiKey, setApiKey] = useState('')
  const [draft, setDraft] = useState(() => draftOf(existing))
  const [other, setOther] = useState(false)
  const preset = presetFor(baseUrl)
  const presetId: PresetId | undefined = preset?.id ?? (other || baseUrl ? 'other' : undefined)
  // Collapsed until asked for: the summary line below already shows what Rook will use.
  const [open, setOpen] = useState(false)
  const urlError = validateUrl(baseUrl)
  const originChanged = Boolean(
    existing && originOf(baseUrl) && originOf(baseUrl) !== originOf(existing.baseUrl),
  )
  const changed = profileChanged(existing, baseUrl, model)
  const hadProfile = Boolean(
    existing && (hasLimits(existing) || hasLimits(existing.detectedLimits)),
  )
  const parsed = parseDraft(draft)
  const limitsInvalid = Object.keys(parsed.errors).length > 0 || Boolean(parsed.form)
  // Detected values belong to the saved endpoint and model only.
  const detected = changed ? undefined : existing?.detectedLimits
  // Valid fields only: a field with a typing error counts as blank until it is fixed.
  const effective = effectiveLimits(parsed.limits, detected)
  const insecure = (() => {
    try {
      const u = new URL(baseUrl.trim())
      return u.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
    } catch {
      return false
    }
  })()

  // A different endpoint or model is a different profile: drop what was saved for the old one.
  const editProfile = (nextUrl: string, nextModel: string) => {
    const next = profileChanged(existing, nextUrl, nextModel)
    if (next !== changed) {
      setDraft(next ? emptyDraft() : draftOf(existing))
    }
    setBaseUrl(nextUrl)
    setModel(nextModel)
  }

  // A preset fills the endpoint, and the name while it is empty or still another preset's name.
  const choosePreset = (id: PresetId) => {
    const next = ENDPOINT_PRESETS.find((p) => p.id === id)
    setOther(id === 'other')
    editProfile(next?.url ?? '', model)
    if (
      id !== 'other' &&
      next &&
      (!name.trim() || ENDPOINT_PRESETS.some((p) => p.label === name))
    ) {
      setName(next.label)
    }
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (urlError) {
      return
    }
    if (limitsInvalid) {
      setOpen(true)
      return
    }
    save.mutate(
      {
        // The contract has optional keys, not undefined values: leave a field out to leave it unset.
        ...(existing ? { id: existing.id } : null),
        name: name.trim(),
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        // Omit the key to keep the saved one; the server only keeps it for the same origin.
        ...(apiKey ? { apiKey } : null),
        ...limitFields(parsed.limits, existing ? pickLimits(existing) : undefined, changed),
      },
      {
        onSuccess: () => {
          setApiKey('')
          onClose()
        },
      },
    )
  }

  return (
    <Dialog open={target !== null} onOpenChange={(o) => !o && !save.isPending && onClose()}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
        <div className="shrink-0 px-4 pt-4 pr-12 pb-3">
          <DialogTitle className="font-sans text-lg leading-tight font-semibold">
            {existing ? 'Edit provider' : 'Add provider'}
          </DialogTitle>
          <DialogDescription className="sr-only">
            Configure an OpenAI-compatible model endpoint.
          </DialogDescription>
        </div>
        <form
          onSubmit={submit}
          className="flex min-h-0 flex-1 flex-col [&_input]:text-sm"
          noValidate
        >
          <Tabs
            value={open ? 'limits' : 'connection'}
            onValueChange={(v) => setOpen(v === 'limits')}
            className="min-h-0 flex-1 gap-3"
          >
            <TabsList
              aria-label="Provider settings"
              className="mx-4 w-auto shrink-0 group-data-horizontal/tabs:h-10"
            >
              <TabsTrigger value="connection">Connection</TabsTrigger>
              <TabsTrigger value="limits">
                Model limits{limitsInvalid ? ' · Check values' : ''}
              </TabsTrigger>
            </TabsList>
            <TabsContent
              value="connection"
              className="min-h-0 space-y-3.5 overflow-y-auto px-4 pb-4"
            >
              {!existing && <EndpointPresets selected={presetId} onChoose={choosePreset} />}
              <TextField
                label="Name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoComplete="off"
                required
                autoFocus
              />
              <TextField
                label="Endpoint"
                value={baseUrl}
                onChange={(e) => editProfile(e.target.value, model)}
                placeholder="https://api.example.com/v1"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                error={urlError}
                hint={
                  insecure
                    ? 'This endpoint uses plain http, so your code and key travel unencrypted.'
                    : undefined
                }
                className="[&_input]:font-mono"
              />
              <TextField
                label="Model"
                value={model}
                onChange={(e) => editProfile(baseUrl, e.target.value)}
                placeholder={preset?.model || undefined}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                className="[&_input]:font-mono"
              />
              <TextField
                label="API key"
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                autoComplete="off"
                placeholder={existing?.hasKey && !originChanged ? '•••••••• saved' : ''}
                hint={
                  originChanged
                    ? 'The host changed, so Rook won’t reuse the saved key. Enter a new one if this endpoint needs it.'
                    : existing?.hasKey
                      ? 'Leave blank to keep the saved key.'
                      : 'Optional. Local endpoints often need none. Rook stores keys encrypted on this server.'
                }
              />
              {!open && !limitsInvalid && (
                <p
                  className="pt-1 text-[0.8rem] leading-snug text-muted-foreground"
                  data-testid="effective-limits"
                >
                  <LimitsItems limits={effective} />
                </p>
              )}
            </TabsContent>
            <TabsContent value="limits" className="min-h-0 overflow-y-auto px-4 pb-4">
              <div className="space-y-3">
                <p className="text-[0.8rem] leading-snug text-muted-foreground">
                  Leave a field blank to use the value shown. That’s what the endpoint reports, or
                  Rook’s default if it doesn’t say. These apply to one request. The token budget in
                  Settings applies to a whole pass.
                </p>
                {changed && hadProfile && (
                  <p role="status" className="text-[0.8rem] leading-snug text-warning">
                    You changed the endpoint or model, so the limits saved for the old one are
                    cleared.
                  </p>
                )}
                {LIMIT_KEYS.map((key) => {
                  const note = fieldNote(key, effective, detected)
                  return (
                    <TextField
                      key={key}
                      label={`${LIMIT_LABEL[key]} (tokens)`}
                      value={draft[key]}
                      onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}
                      inputMode="numeric"
                      autoComplete="off"
                      spellCheck={false}
                      // Display only: placeholders are never part of the draft or the request.
                      placeholder={note.placeholder ?? ''}
                      error={parsed.errors[key]}
                      hint={note.hint}
                      className="[&_input]:tabular-nums"
                    />
                  )
                })}
                {parsed.form && (
                  <p role="alert" className="text-[0.8rem] text-destructive">
                    {parsed.form}
                  </p>
                )}
              </div>
            </TabsContent>
          </Tabs>
          {save.isError && (
            <div className="px-4 pb-3">
              <FormError>{errorMessage(save.error)}</FormError>
            </div>
          )}
          <DialogFooter
            data-testid="provider-actions"
            className="mx-0 mb-0 shrink-0 flex-row justify-end gap-2"
          >
            <Button type="button" variant="ghost" onClick={onClose} disabled={save.isPending}>
              Cancel
            </Button>
            <SubmitButton
              pending={save.isPending}
              disabled={
                !name.trim() ||
                !baseUrl.trim() ||
                !model.trim() ||
                Boolean(urlError) ||
                limitsInvalid
              }
            >
              {existing ? 'Save changes' : 'Add provider'}
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** Window, output reserve and input with their sources, as quiet inline items. */
function LimitsItems({ limits }: { limits: EffectiveLimits }) {
  return (
    <span className="tnum inline-flex flex-wrap gap-x-2.5">
      {limitsLine(limits).map((item) => (
        <span key={item.key} className="whitespace-nowrap">
          {item.label} <span className="text-foreground">{item.value}</span> · {item.source}
        </span>
      ))}
    </span>
  )
}

/** For the test result: what Rook will plan around, and where each value comes from. */
export function ProviderLimitsLine({ provider }: { provider: Provider }) {
  return (
    <span className="font-sans">
      <LimitsItems limits={providerLimits(provider)} />
    </span>
  )
}

export function TestDialog({
  provider,
  onClose,
}: {
  /** The current saved provider, from the snapshot, so discovered limits show after the test. */
  provider: Provider | null
  onClose: () => void
}) {
  const test = useTestProvider()
  const [results, setResults] = useState<Array<ProviderCheck> | undefined>()
  const passed = results?.every((c) => c.ok)

  const close = () => {
    test.reset()
    setResults(undefined)
    onClose()
  }

  return (
    <Dialog open={provider !== null} onOpenChange={(o) => !o && !test.isPending && close()}>
      <DialogContent className="sm:max-w-md">
        <DialogTitle className="font-sans text-lg leading-tight font-semibold">
          Test {provider?.name}
        </DialogTitle>
        <DialogDescription className="text-sm leading-snug text-muted-foreground">
          Rook sends a few short test prompts to{' '}
          <span className="font-mono text-foreground">
            {provider ? hostOf(provider.baseUrl) : ''}
          </span>{' '}
          and asks for its model limits. No repository code is sent. This may use a little paid
          quota.
        </DialogDescription>
        {results && (
          <section aria-label="Test results" aria-live="polite" className="space-y-2">
            <p className="text-[0.86rem] font-medium">
              {passed ? 'Passed every check just now.' : 'Some checks failed just now.'}
            </p>
            <CheckList results={results} />
          </section>
        )}
        {results && provider && (
          <p
            className="text-[0.8rem] leading-snug text-muted-foreground"
            data-testid="tested-limits"
          >
            <ProviderLimitsLine provider={provider} />
          </p>
        )}
        <FormError>{test.isError ? errorMessage(test.error) : undefined}</FormError>
        <DialogFooter className="flex flex-row justify-end gap-2">
          <Button variant="ghost" onClick={close} disabled={test.isPending}>
            {results ? 'Close' : 'Cancel'}
          </Button>
          <Button
            disabled={test.isPending || !provider}
            onClick={() =>
              provider &&
              test.mutate(provider.id, {
                onSuccess: (checks) => {
                  recordProviderTest(provider, checks)
                  setResults(checks)
                },
              })
            }
          >
            {test.isPending && <Spinner />}
            {results ? 'Run again' : 'Run test'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** The checks a provider test returned, passed or failed, with the provider's own detail. */
export function CheckList({ results }: { results: ReadonlyArray<ProviderCheck> }) {
  return (
    <ul className="m-0 list-none space-y-2 p-0">
      {results.map((c) => (
        <li key={c.name} className="flex items-start gap-2 text-[0.88rem]">
          {c.ok ? (
            <CircleCheckIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
          ) : (
            <CircleXIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
          )}
          <span className="min-w-0">
            <span className="font-medium">{c.name}</span>
            <span className="sr-only">{c.ok ? ', passed' : ', failed'}</span>
            {c.detail && (
              <span className="block text-[0.8rem] break-words text-muted-foreground">
                {c.detail}
              </span>
            )}
          </span>
        </li>
      ))}
      {results.length === 0 && (
        <li className="text-[0.88rem] text-muted-foreground">The provider returned no checks.</li>
      )}
    </ul>
  )
}
