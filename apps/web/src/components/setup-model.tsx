import { useRef, useState } from 'react'
import type { Provider, ProviderCheck } from '@rook/core'
import { FormError, TextField } from './form'
import { CheckList, validateUrl } from './provider-dialogs'
import { StepFooter, StepFrame } from './setup-frame'
import { Button } from './ui/button'
import { Spinner } from './ui/spinner'
import { errorMessage } from '../lib/api'
import { useSaveProvider, useTestProvider } from '../lib/queries'
import { MODEL_PRESETS, pointsAtRookItself, presetFor, providerName } from '../lib/setup'
import type { PresetId, SetupStep } from '../lib/setup'
import { cn } from '../lib/utils'

const PRESETS: Array<{ id: PresetId; label: string; url: string }> = [
  ...MODEL_PRESETS,
  { id: 'other', label: 'Other', url: '' },
]

/**
 * Endpoint, model and key. Nothing reaches the endpoint until Save and test (or a review): saving only
 * stores the profile and the key, encrypted, on this server.
 */
export function ModelStep({
  provider,
  finished,
  focus,
  onBack,
  onContinue,
}: {
  /** The default provider, if one exists. The form edits it rather than adding another. */
  provider: Provider | undefined
  finished: Record<SetupStep, boolean>
  focus: boolean
  onBack: () => void
  onContinue: () => void
}) {
  const save = useSaveProvider()
  const test = useTestProvider()
  const [endpoint, setEndpoint] = useState(provider?.baseUrl ?? '')
  const [model, setModel] = useState(provider?.model ?? '')
  const [apiKey, setApiKey] = useState('')
  const [other, setOther] = useState(false)
  const [results, setResults] = useState<Array<ProviderCheck>>()
  const [action, setAction] = useState<'test' | 'continue'>()
  const endpointRef = useRef<HTMLInputElement>(null)

  const preset = presetFor(endpoint)
  const selected: PresetId | undefined = preset?.id ?? (other || endpoint ? 'other' : undefined)
  const urlError = validateUrl(endpoint)
  const complete = Boolean(endpoint.trim() && model.trim() && !urlError)
  const sameHost = (() => {
    try {
      return (
        Boolean(provider) &&
        new URL(endpoint.trim()).origin === new URL(provider?.baseUrl ?? '').origin
      )
    } catch {
      return false
    }
  })()
  const dirty =
    !provider ||
    apiKey !== '' ||
    endpoint.trim().replace(/\/+$/, '') !== provider.baseUrl ||
    model.trim() !== provider.model
  const insecure = (() => {
    try {
      const u = new URL(endpoint.trim())
      return u.protocol === 'http:' && !pointsAtRookItself(endpoint)
    } catch {
      return false
    }
  })()

  const choose = (id: PresetId) => {
    setResults(undefined)
    test.reset()
    if (id === 'other') {
      setOther(true)
      setEndpoint('')
      endpointRef.current?.focus()
      return
    }
    setOther(false)
    setEndpoint(PRESETS.find((p) => p.id === id)?.url ?? '')
  }

  /** Store the profile if it changed. Resolves with the provider to test or use. */
  const store = async (): Promise<Provider> => {
    if (provider && !dirty) {
      return provider
    }
    const saved = await save.mutateAsync({
      ...(provider ? { id: provider.id } : null),
      name: provider?.name ?? providerName(endpoint).slice(0, 100),
      baseUrl: endpoint.trim(),
      model: model.trim(),
      // Omit the key to keep the saved one; the server only keeps it for the same origin.
      ...(apiKey ? { apiKey } : null),
    })
    setApiKey('')
    return saved
  }

  const runTest = () => {
    setAction('test')
    setResults(undefined)
    test.reset()
    void store().then(
      (saved) => test.mutate(saved.id, { onSuccess: setResults }),
      () => undefined,
    )
  }
  const next = () => {
    if (!complete) {
      onContinue()
      return
    }
    setAction('continue')
    void store().then(onContinue, () => undefined)
  }

  const busy = save.isPending || test.isPending
  const passed = results?.every((c) => c.ok)
  const footer = (
    <StepFooter onBack={onBack}>
      <Button
        variant="outline"
        className="h-10 sm:h-9"
        disabled={!complete || busy}
        onClick={runTest}
      >
        {busy && action === 'test' && <Spinner />}
        Save and test
      </Button>
      {complete || provider ? (
        <Button
          className="h-10 px-4 sm:h-9"
          disabled={busy || (!complete && Boolean(endpoint || model))}
          onClick={next}
        >
          {busy && action === 'continue' && <Spinner />}
          Continue
        </Button>
      ) : (
        <Button variant="ghost" className="h-10 sm:h-9" onClick={onContinue}>
          Skip
        </Button>
      )}
    </StepFooter>
  )

  return (
    <StepFrame
      step="model"
      finished={finished}
      focus={focus}
      title="Add a model"
      lead="Any endpoint that speaks the OpenAI Chat Completions API. Your code only goes there."
      footer={footer}
    >
      <div role="group" aria-label="Endpoint presets" className="flex flex-wrap gap-1.5">
        {PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            aria-pressed={selected === p.id}
            onClick={() => choose(p.id)}
            className={cn(
              'h-8 rounded-full border px-3 text-[0.82rem] transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50',
              selected === p.id
                ? 'border-primary text-foreground'
                : 'border-border text-muted-foreground hover:border-muted-foreground/50 hover:text-foreground',
            )}
          >
            {p.label}
          </button>
        ))}
      </div>
      <form
        className="space-y-4"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          next()
        }}
      >
        <TextField
          ref={endpointRef}
          label="Endpoint"
          name="endpoint"
          value={endpoint}
          onChange={(e) => {
            setEndpoint(e.target.value)
            setResults(undefined)
          }}
          placeholder="https://api.example.com/v1"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          inputMode="url"
          error={urlError}
          hint={
            insecure
              ? 'This uses plain http, so your code and key travel unencrypted.'
              : pointsAtRookItself(endpoint)
                ? 'localhost means the machine or container Rook runs in, not this browser.'
                : undefined
          }
          className="[&_input]:font-mono"
        />
        <TextField
          label="Model"
          name="model"
          value={model}
          onChange={(e) => {
            setModel(e.target.value)
            setResults(undefined)
          }}
          placeholder={preset?.model || undefined}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          className="[&_input]:font-mono"
        />
        <TextField
          label="API key"
          name="apiKey"
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          autoComplete="off"
          placeholder={provider?.hasKey && sameHost ? '•••••••• saved' : undefined}
          hint={
            provider?.hasKey && sameHost
              ? 'Leave it empty to keep the saved key.'
              : 'Optional. Stored encrypted on this server.'
          }
        />
        {/* Enter submits like Continue. */}
        <button type="submit" hidden tabIndex={-1} />
      </form>
      <p className="text-[0.8rem] leading-snug text-muted-foreground">
        Save and test sends a short test prompt to the endpoint, not repository code.
      </p>
      <FormError>
        {save.isError
          ? errorMessage(save.error)
          : test.isError
            ? `The test didn’t run: ${errorMessage(test.error)}`
            : undefined}
      </FormError>
      {results && (
        <section aria-label="Test results" aria-live="polite" className="space-y-2">
          <p className="text-[0.86rem] font-medium">
            {passed ? 'The endpoint passed every check.' : 'Some checks failed.'}
          </p>
          <CheckList results={results} />
        </section>
      )}
    </StepFrame>
  )
}
