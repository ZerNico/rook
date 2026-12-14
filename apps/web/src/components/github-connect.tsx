import { useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ExternalLinkIcon, FileKeyIcon } from 'lucide-react'
import { AreaField, FormError, SubmitButton, TextField } from './form'
import { Button } from './ui/button'
import { errorMessage } from '../lib/api'
import { useConnectHost, useSyncRepositories } from '../lib/queries'

const BASE =
  'https://github.com/settings/apps/new?public=false&webhook_active=false&metadata=read&contents=read'
// Webhooks stay off: Rook polls outbound only. Homepage is required by GitHub, so it is left to you.
export const REGISTER_READ_ONLY = `${BASE}&pull_requests=read`
// Checks: write is for optional progress status checks; comments still post without it.
export const REGISTER_WITH_POSTING = `${BASE}&pull_requests=write&checks=write`

export function looksLikePrivateKey(value: string) {
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----/.test(value)
}

export function GithubConnectForm({ onDone }: { onDone?: () => void }) {
  const connect = useConnectHost()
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

  const error = connect.isError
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
        pending={connect.isPending || sync.isPending}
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
  return (
    <ol className="m-0 grid list-none gap-4 p-0 text-[0.86rem] leading-snug [counter-reset:step]">
      <Step title="Register an App on GitHub">
        <p className="text-muted-foreground">
          Rook doesn’t use webhooks, so your server doesn’t need a public URL. A read-only App is
          enough for private reviews. Pick posting if you want Rook to comment on pull requests. It
          also asks for the Checks permission, which lets Rook show a status check. To add these to
          an App you already have, change its permissions on GitHub and accept the update.
        </p>
        <ul className="m-0 mt-2 flex list-none flex-wrap gap-2 p-0">
          <li>
            <ExternalButton href={REGISTER_READ_ONLY}>Register read-only App</ExternalButton>
          </li>
          <li>
            <ExternalButton href={REGISTER_WITH_POSTING}>Register with posting</ExternalButton>
          </li>
        </ul>
      </Step>
      <Step title="Generate a private key and install the App">
        <p className="text-muted-foreground">
          On the App’s page, generate a private key. Then install the App on the repositories you
          want reviewed.
        </p>
      </Step>
      <Step title="Paste the App ID and key">
        <p className="text-muted-foreground">Rook connects and loads your repositories.</p>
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

function ExternalButton({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Button
      variant="outline"
      size="sm"
      render={<a href={href} target="_blank" rel="noreferrer noopener" />}
    >
      {children}
      <ExternalLinkIcon data-icon="inline-end" />
    </Button>
  )
}
