import { useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { FileKeyIcon } from 'lucide-react'
import { AreaField, FormError, SubmitButton, TextField } from './form'
import { Button } from './ui/button'
import { Spinner } from './ui/spinner'
import { errorMessage } from '../lib/api'
import { useConnectHost, useStartRegistration, useSyncRepositories } from '../lib/queries'

/** Hand the manifest to GitHub with a top-level form POST. GitHub returns here with a code. */
export function submitManifest({ url, manifest }: { url: string; manifest: string }) {
  const form = document.createElement('form')
  form.method = 'post'
  form.action = url
  form.hidden = true
  const field = document.createElement('input')
  field.type = 'hidden'
  field.name = 'manifest'
  field.value = manifest
  form.append(field)
  document.body.append(form)
  form.submit()
}

export function looksLikePrivateKey(value: string) {
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----/.test(value)
}

export function GithubConnectForm({
  onDone,
  prepare,
}: {
  onDone?: () => void
  /** Runs before connecting, for example to save defaults the first sync should apply. */
  prepare?: () => Promise<void>
}) {
  const connect = useConnectHost()
  const [preparing, setPreparing] = useState(false)
  const [prepareError, setPrepareError] = useState<string | undefined>()
  const sync = useSyncRepositories()
  const [appId, setAppId] = useState('')
  const [privateKey, setPrivateKey] = useState('')
  const [keyError, setKeyError] = useState<string | undefined>()
  const fileRef = useRef<HTMLInputElement>(null)

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!/^\d+$/.test(appId.trim())) {
      return
    }
    if (!looksLikePrivateKey(privateKey)) {
      setKeyError(
        'This doesn’t look like a private key. It should start with -----BEGIN and end with PRIVATE KEY-----.',
      )
      return
    }
    setKeyError(undefined)
    setPrepareError(undefined)
    const run = () =>
      connect.mutate(
        {
          provider: 'github',
          origin: 'https://github.com',
          account: appId.trim(),
          credential: privateKey.trim(),
        },
        {
          onSuccess: () => {
            // The key is on the server now. Do not keep a copy in the browser.
            setPrivateKey('')
            setAppId('')
            sync.mutate(undefined, { onSettled: () => onDone?.() })
          },
        },
      )
    if (!prepare) {
      run()
      return
    }
    setPreparing(true)
    prepare().then(
      () => {
        setPreparing(false)
        run()
      },
      (error: unknown) => {
        setPreparing(false)
        setPrepareError(errorMessage(error))
      },
    )
  }

  const readFile = (file: File | undefined) => {
    if (!file) {
      return
    }
    void file.text().then((text) => {
      setPrivateKey(text)
      setKeyError(undefined)
    })
  }

  const error = prepareError
    ? prepareError
    : connect.isError
      ? errorMessage(connect.error)
      : sync.isError
        ? `Connected, but syncing failed: ${errorMessage(sync.error)}`
        : undefined

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
      <TextField
        label="App ID"
        name="appId"
        inputMode="numeric"
        autoComplete="off"
        spellCheck={false}
        required
        value={appId}
        onChange={(e) => setAppId(e.target.value)}
        hint="You’ll find it at the top of your GitHub App’s settings page."
        className="max-w-48 [&_input]:font-mono"
      />
      <AreaField
        label="Private key"
        name="privateKey"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        required
        rows={5}
        value={privateKey}
        onChange={(e) => {
          setPrivateKey(e.target.value)
          setKeyError(undefined)
        }}
        placeholder="-----BEGIN RSA PRIVATE KEY-----"
        error={keyError}
        hint="Rook stores it encrypted on this server and never shows it again."
        className="[&_textarea]:font-mono [&_textarea]:text-[0.75rem]"
      />
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={fileRef}
          type="file"
          accept=".pem,.key,text/plain"
          className="sr-only"
          tabIndex={-1}
          aria-hidden
          onChange={(e) => {
            readFile(e.target.files?.[0])
            e.target.value = ''
          }}
        />
        <Button type="button" variant="outline" size="sm" onClick={() => fileRef.current?.click()}>
          <FileKeyIcon data-icon="inline-start" />
          Load .pem file
        </Button>
        <span className="text-[0.78rem] text-muted-foreground">
          The file stays in your browser.
        </span>
      </div>
      <FormError>{error}</FormError>
      <SubmitButton
        pending={preparing || connect.isPending || sync.isPending}
        disabled={!appId.trim() || !privateKey.trim()}
      >
        {connect.isPending
          ? 'Connecting…'
          : sync.isPending
            ? 'Syncing repositories…'
            : 'Connect GitHub App'}
      </SubmitButton>
    </form>
  )
}

export function RegisterHelp() {
  const register = useStartRegistration()
  const create = (posting: boolean) =>
    register.mutate(
      { posting },
      {
        onSuccess: (form) => submitManifest(form),
      },
    )
  return (
    <ol className="m-0 grid list-none gap-4 p-0 text-[0.86rem] leading-snug [counter-reset:step]">
      <Step title="Create the App on GitHub">
        <p className="text-muted-foreground">
          Rook fills in the App for you. GitHub asks you to confirm its name, then sends you back
          here and Rook connects it. A read-only App is enough for private reviews. Pick posting if
          you want Rook to comment on pull requests. It also asks for the Checks permission, which
          lets Rook show a status check.
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={register.isPending}
            onClick={() => create(false)}
          >
            {register.isPending && register.variables?.posting === false && <Spinner />}
            Create read-only App
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={register.isPending}
            onClick={() => create(true)}
          >
            {register.isPending && register.variables?.posting === true && <Spinner />}
            Create with posting
          </Button>
        </div>
        <FormError>{register.isError ? errorMessage(register.error) : undefined}</FormError>
      </Step>
      <Step title="Install the App">
        <p className="text-muted-foreground">
          Back in Rook, choose Add repositories and pick the repositories you want reviewed.
        </p>
      </Step>
      <Step title="Or connect an App you already have">
        <p className="text-muted-foreground">
          Paste its App ID and a private key generated on its settings page. To add permissions to
          an App you already have, change them on GitHub and accept the update.
        </p>
      </Step>
    </ol>
  )
}

function Step({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <li className="grid grid-cols-[1.5rem_1fr] gap-x-2.5 [counter-increment:step]">
      <span
        aria-hidden
        className="mt-px grid size-6 place-items-center rounded-full bg-accent-soft text-[0.75rem] font-medium text-primary tabular-nums before:content-[counter(step)]"
      />
      <div className="min-w-0">
        <h3 className="text-[0.9rem] font-medium text-foreground">{title}</h3>
        <div className="mt-0.5">{children}</div>
      </div>
    </li>
  )
}
