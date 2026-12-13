import { useState } from 'react'
import type { FormEvent } from 'react'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { AuthShell } from '../components/auth-shell'
import { FormError, SubmitButton, TextField } from '../components/form'
import { Button } from '../components/ui/button'
import { errorMessage } from '../lib/api'
import { requireAnonymous, safeRedirect } from '../lib/guards'
import { searchString } from '../lib/search'
import { statusQuery, useAuthMutations } from '../lib/queries'

export const Route = createFileRoute('/login')({
  validateSearch: (s: unknown): { redirect?: string } => ({
    redirect: safeRedirect(searchString(s, 'redirect')),
  }),
  beforeLoad: ({ context }) => requireAnonymous(context.queryClient, 'login'),
  component: LoginPage,
})

function LoginPage() {
  const { redirect } = Route.useSearch()
  const navigate = useNavigate()
  const status = useQuery(statusQuery)
  const { login } = useAuthMutations()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')

  const proxy = status.data?.mode === 'trusted-proxy'

  const submit = (e: FormEvent) => {
    e.preventDefault()
    login.mutate(
      { username: username.trim(), password },
      {
        onSuccess: () => {
          setPassword('')
          void navigate({ href: redirect ?? '/reviews', replace: true })
        },
      },
    )
  }

  if (proxy) {
    return (
      <AuthShell
        title="Access is managed by your proxy"
        lead="Rook is running behind a trusted authentication proxy. Sign in there; Rook does not accept a password in this mode."
      >
        <FormError>Your proxy did not present an allowed identity for this request.</FormError>
        <Button className="mt-4" variant="outline" onClick={() => void status.refetch()}>
          Check again
        </Button>
      </AuthShell>
    )
  }

  return (
    <AuthShell title="Sign in" lead="Use your administrator account.">
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <TextField
          label="Username"
          name="username"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          autoFocus
          required
          value={username}
          onChange={(e) => setUsername(e.target.value)}
        />
        <TextField
          label="Password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <FormError>{login.isError ? errorMessage(login.error) : undefined}</FormError>
        <SubmitButton
          pending={login.isPending}
          disabled={!username.trim() || !password}
          className="w-full"
          size="lg"
        >
          Sign in
        </SubmitButton>
      </form>
      <p className="mt-4 text-[0.8rem] leading-snug text-muted-foreground">
        There is no email recovery. If you lost the password, reset it with the local CLI on the
        host.
      </p>
    </AuthShell>
  )
}
