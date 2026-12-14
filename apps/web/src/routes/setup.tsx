import { useState } from 'react'
import type { FormEvent } from 'react'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { AuthShell } from '../components/auth-shell'
import { FormError, SubmitButton, TextField } from '../components/form'
import { errorMessage } from '../lib/api'
import { requireAnonymous } from '../lib/guards'
import { useAuthMutations } from '../lib/queries'

export const Route = createFileRoute('/setup')({
  beforeLoad: ({ context }) => requireAnonymous(context.queryClient, 'setup'),
  component: SetupPage,
})

const setupCommand = 'docker compose exec rook cat /data/setup-token'
function SetupPage() {
  const [copied, setCopied] = useState('Copy command')
  const navigate = useNavigate()
  const { setup } = useAuthMutations()
  const [token, setToken] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [touched, setTouched] = useState(false)

  // Hint once the confirmation is as long as the password, or after the field is left.
  const mismatch =
    confirm !== '' && password !== confirm && (touched || confirm.length >= password.length)
  const ready = token.trim() && username.trim() && password && confirm === password

  const submit = (e: FormEvent) => {
    e.preventDefault()
    setTouched(true)
    if (!ready) {
      return
    }
    setup.mutate(
      { token: token.trim(), username: username.trim(), password },
      {
        onSuccess: () => {
          setPassword('')
          setConfirm('')
          setToken('')
          void navigate({ to: '/reviews', search: {} })
        },
      },
    )
  }

  return (
    <AuthShell
      title="Set up Rook"
      lead="Create the administrator account with your one-time setup token."
    >
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <TextField
          label="Setup token"
          name="token"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          autoFocus
          required
          value={token}
          onChange={(e) => setToken(e.target.value)}
          hint={
            <>
              It’s in the <code>setup-token</code> file in your data directory. You can also print
              it with this command.
              <code className="mt-1.5 block select-all rounded bg-muted px-2 py-1.5 font-mono text-[0.76rem] break-words text-foreground">
                {setupCommand}
              </code>
              <button
                type="button"
                className="mt-1 min-h-8 font-medium text-primary hover:underline"
                onClick={() => {
                  if (!navigator.clipboard) {
                    setCopied('Select the command to copy')
                    return
                  }
                  void navigator.clipboard.writeText(setupCommand).then(
                    () => setCopied('Copied'),
                    () => setCopied('Select the command to copy'),
                  )
                }}
              >
                {copied}
              </button>
            </>
          }
          className="[&_input]:font-mono"
        />
        <TextField
          label="Username"
          name="username"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          required
          value={username}
          onChange={(e) => setUsername(e.target.value)}
        />
        <TextField
          label="Password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          hint="At least 12 characters. Resetting it later needs access to the server."
        />
        <TextField
          label="Confirm password"
          name="confirm"
          type="password"
          autoComplete="new-password"
          required
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          onBlur={() => setTouched(true)}
          error={mismatch ? 'Passwords do not match.' : undefined}
        />
        <FormError>{setup.isError ? errorMessage(setup.error) : undefined}</FormError>
        <SubmitButton pending={setup.isPending} disabled={!ready} className="w-full" size="lg">
          Create administrator
        </SubmitButton>
      </form>
    </AuthShell>
  )
}
