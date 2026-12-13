// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Schema } from 'effect'
import type { Review, Snapshot } from '@rook/core'
import { usePublishReview, keys } from './queries'
import { errorMessage } from './api'
import { jsonResponse, requestBody, requestUrl } from '../test/dom'
import { makeReview } from '../test/factories'

const DIGEST = 'd'.repeat(64)

afterEach(() => vi.unstubAllGlobals())

function setup(respond: () => Response) {
  const calls: Array<{ method: string; url: string; body: unknown }> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        method: init?.method ?? 'GET',
        url: requestUrl(input),
        body: requestBody(init, Schema.Unknown),
      })
      return respond()
    }),
  )
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const before = makeReview({ phase: 'completed', preview: true })
  qc.setQueryData<Review>(keys.review('r1'), before)
  qc.setQueryData<Snapshot>(keys.snapshot, {
    cursor: 1,
    reviews: [before],
    repositories: [],
    providers: [],
  })
  qc.setQueryData(keys.publication('r1'), { body: 'b', comments: [], confirmation: DIGEST })
  const hook = renderHook(() => usePublishReview(), {
    wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
  })
  return { qc, calls, hook }
}

describe('usePublishReview', () => {
  it('posts only the confirmation, then caches the published review and refreshes the plan', async () => {
    const published = makeReview({
      phase: 'completed',
      preview: false,
      updatedAt: '2026-12-13T10:05:00.000Z',
    })
    const { qc, calls, hook } = setup(() => jsonResponse(published))
    hook.result.current.mutate({ id: 'r1', confirmation: DIGEST })
    await waitFor(() => expect(hook.result.current.isSuccess).toBe(true))
    expect(calls).toEqual([
      { method: 'POST', url: '/api/reviews/r1/publish', body: { confirmation: DIGEST } },
    ])
    expect(qc.getQueryData<Review>(keys.review('r1'))?.preview).toBe(false)
    expect(qc.getQueryData<Snapshot>(keys.snapshot)?.reviews[0].preview).toBe(false)
    expect(qc.getQueryState(keys.publication('r1'))?.isInvalidated).toBe(true)
  })

  it('does not retry a failure, shows the safe API message and refreshes detail, list and plan', async () => {
    const { qc, calls, hook } = setup(() =>
      jsonResponse({ error: 'The pull request changed. Review the new preview.' }, 409),
    )
    hook.result.current.mutate({ id: 'r1', confirmation: DIGEST })
    await waitFor(() => expect(hook.result.current.isError).toBe(true))
    expect(calls).toHaveLength(1)
    expect(errorMessage(hook.result.current.error)).toBe(
      'The pull request changed. Review the new preview.',
    )
    expect(qc.getQueryData<Review>(keys.review('r1'))?.preview).toBe(true)
    expect(qc.getQueryState(keys.review('r1'))?.isInvalidated).toBe(true)
    expect(qc.getQueryState(keys.snapshot)?.isInvalidated).toBe(true)
    expect(qc.getQueryState(keys.publication('r1'))?.isInvalidated).toBe(true)
  })

  it('does not retry a server error either', async () => {
    const { calls, hook } = setup(() => jsonResponse({ error: 'Publishing failed.' }, 500))
    hook.result.current.mutate({ id: 'r1', confirmation: DIGEST })
    await waitFor(() => expect(hook.result.current.isError).toBe(true))
    expect(calls).toHaveLength(1)
  })
})
