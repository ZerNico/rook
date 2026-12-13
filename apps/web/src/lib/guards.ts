// oxlint-disable typescript/only-throw-error -- TanStack Router redirect() is thrown by design
import { redirect } from '@tanstack/react-router'
import type { QueryClient } from '@tanstack/react-query'
import type { Status } from '@rook/core'
import { statusQuery } from './queries'

/** Only same-app paths may be used as a post-login destination. */
export function safeRedirect(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) {
    return undefined
  }
  if (value.includes('\t') || value.includes('\n') || value.includes('\r')) {
    return undefined
  }
  if (value.startsWith('/login') || value.startsWith('/setup')) {
    return undefined
  }
  return value
}

export async function requireAuth(qc: QueryClient, href: string): Promise<Status> {
  const status = await qc.ensureQueryData(statusQuery)
  if (status.auth === 'setup') {
    throw redirect({ to: '/setup' })
  }
  if (status.auth === 'anonymous') {
    throw redirect({ to: '/login', search: { redirect: safeRedirect(href) } })
  }
  return status
}

/** Sign-in and setup pages bounce signed-in operators into the app. */
export async function requireAnonymous(qc: QueryClient, page: 'login' | 'setup'): Promise<Status> {
  const status = await qc.ensureQueryData(statusQuery)
  if (status.auth === 'authenticated') {
    throw redirect({ to: '/reviews' })
  }
  if (page === 'login' && status.auth === 'setup') {
    throw redirect({ to: '/setup' })
  }
  if (page === 'setup' && status.auth === 'anonymous') {
    throw redirect({ to: '/login', search: {} })
  }
  return status
}
