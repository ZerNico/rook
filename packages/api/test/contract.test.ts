import type { Effect } from 'effect'
import { Schema } from 'effect'
import { HttpApiClient, OpenApi } from 'effect/http-api'
import { Provider, Review, ReviewSeries, Snapshot } from '@rook/core/schemas'
import { expect, expectTypeOf, it } from 'vitest'
import { RookApi, PathFilters, apiFailure, isApiFailure, EventFrame } from '../src/index'
import type { SettingsPatch } from '../src/index'
import type { ReviewLimits } from '@rook/core'

it('publishes the JSON endpoints from the same contract used to build the client', () => {
  const spec = OpenApi.fromApi(RookApi)
  expect(spec.info.title).toBe('Rook API')
  const endpoints = Object.values(RookApi.groups.rook.endpoints)
  expect(endpoints).toHaveLength(26)
  for (const endpoint of endpoints) {
    const path = endpoint.path.replaceAll(/:(\w+)/g, '{$1}')
    expect(spec.paths[path]).toHaveProperty(endpoint.method.toLowerCase())
  }
  expect(spec.paths['/api/providers/{id}'].delete?.responses).toHaveProperty('401')
  expect(spec.paths['/api/events']).toBeUndefined()
})

it('decodes nested DTOs and drops undeclared provider fields', () => {
  const data = {
    id: 'p',
    model: 'test',
    baseUrl: 'https://example.invalid/v1',
    name: 'Test',
    hasKey: true,
    apiKey: 'not-a-real-key',
  }
  expect(Schema.encodeUnknownSync(Provider)(data)).not.toHaveProperty('apiKey')
  const invalid = { cursor: 2, reviews: [], providers: [{ ...data, hasKey: 1 }], repositories: [] }
  expect(() => Schema.decodeUnknownSync(Snapshot)(invalid)).toThrow()
  expect(Schema.is(Review)({ phase: 'complete' })).toBe(false)
})

it('validates event variants and closed error status codes', () => {
  expect(Schema.is(EventFrame)({ type: 'review', id: '' })).toBe(false)
  expect(Schema.is(EventFrame)({ type: 'review', id: 'r1' })).toBe(true)
  expect(isApiFailure({ error: 'Malformed', status: 200 })).toBe(false)
  expect(apiFailure(418, 'private details')).toEqual({ status: 500, error: 'Internal error' })
})

it('ties request arguments and return values to endpoint names', () => {
  const makeClient = HttpApiClient.make(RookApi)
  type Client = Effect.Success<typeof makeClient>['rook']
  expectTypeOf<keyof SettingsPatch>().toEqualTypeOf<keyof ReviewLimits>()
  // These are compile-time checks. No request is executed.
  const check = (client: Client) => {
    const snapshot: Effect.Effect<typeof Snapshot.Type, unknown> = client.snapshot()
    client.publishReview({ params: { id: 'r' }, payload: { confirmation: 'a'.repeat(64) } })
    // @ts-expect-error A publication accepts a confirmed digest, not client-written text.
    client.publishReview({ params: { id: 'r' }, payload: { body: 'untrusted' } })
    // @ts-expect-error A review requires a path parameter, not a string URL.
    client.review('/api/status')
    // @ts-expect-error The model is required when creating a provider.
    client.saveProvider({ payload: { name: 'example', baseUrl: 'http://localhost' } })
    // @ts-expect-error The response to /status cannot be selected as Review.
    const wrong: Effect.Effect<typeof Review.Type, unknown> = client.status()
    return { snapshot, wrong }
  }
  expectTypeOf(check).toBeFunction()
})

it('keeps continuation cursors private and bounds repository filters', () => {
  const series = {
    pass: 2,
    previousId: 'prior',
    completedFiles: 3,
    totalFiles: 4,
    reviewedLines: 50,
    priorFindings: 2,
    canContinue: true,
  }
  expect(
    Schema.encodeUnknownSync(ReviewSeries)({ ...series, key: 'internal', files: [[0, -1]] }),
  ).toEqual(series)
  expect(Schema.is(PathFilters)({ pathFilters: ['src/**', '!src/generated/**'] })).toBe(true)
  expect(Schema.is(PathFilters)({ pathFilters: Array.from({ length: 101 }, () => '*') })).toBe(
    false,
  )
})
