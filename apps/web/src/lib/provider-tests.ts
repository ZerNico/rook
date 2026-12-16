import { useSyncExternalStore } from 'react'
import type { Provider, ProviderCheck } from '@rook/core'

/**
 * The last test result per provider, kept in this tab only. The server does not store test
 * results, so a provider is never shown as connected without a test that ran here. A result
 * belongs to the endpoint and model it tested: editing either one hides it.
 */
export interface ProviderTest {
  baseUrl: string
  model: string
  checks: ReadonlyArray<ProviderCheck>
  /** ISO time the result arrived. */
  at: string
}

let results = new Map<string, ProviderTest>()
const listeners = new Set<() => void>()

export function recordProviderTest(
  provider: Pick<Provider, 'id' | 'baseUrl' | 'model'>,
  checks: ReadonlyArray<ProviderCheck>,
  at = new Date().toISOString(),
): void {
  results = new Map(results).set(provider.id, {
    baseUrl: provider.baseUrl,
    model: provider.model,
    checks,
    at,
  })
  for (const listener of listeners) {
    listener()
  }
}

/** Test-only: forget every result. */
export function clearProviderTests(): void {
  results = new Map()
  for (const listener of listeners) {
    listener()
  }
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useProviderTest(
  provider: Pick<Provider, 'id' | 'baseUrl' | 'model'>,
): ProviderTest | undefined {
  const all = useSyncExternalStore(subscribe, () => results)
  const found = all.get(provider.id)
  return found && found.baseUrl === provider.baseUrl && found.model === provider.model
    ? found
    : undefined
}

export const testPassed = (test: ProviderTest) => test.checks.every((c) => c.ok)
