// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query'
import type { MockInstance } from 'vitest'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadApiClient } from './api'
import { createInvalidator, getStreamState, openEventStream } from './events'
import { keys } from './queries'
import { FakeEventSource } from '../test/dom'

describe('event frames', () => {
  it('accepts the three contract frames and rejects everything else', async () => {
    const { decodeEventFrame } = await loadApiClient()
    expect(decodeEventFrame('{"type":"review","id":"r1"}')).toEqual({ type: 'review', id: 'r1' })
    expect(decodeEventFrame('{"type":"snapshot"}')).toEqual({ type: 'snapshot' })
    expect(decodeEventFrame('{"type":"reset"}')).toEqual({ type: 'reset' })
    for (const bad of [
      '{"type":"review"}',
      '{"type":"review","id":""}',
      '{"type":"review","id":7}',
      'not json',
      '{"type":"other"}',
      '[]',
      'null',
      '',
    ]) {
      expect(decodeEventFrame(bad), bad).toBeUndefined()
    }
  })
})

const settingsCalls = (spy: MockInstance<QueryClient['invalidateQueries']>) =>
  spy.mock.calls.filter((c) => JSON.stringify(c[0]?.queryKey) === JSON.stringify(keys.settings))

describe('event stream', () => {
  let qc: QueryClient
  let spy: MockInstance<QueryClient['invalidateQueries']>

  beforeAll(async () => {
    // The shell only opens the stream after its first request, which has loaded the client.
    await loadApiClient()
  })
  beforeEach(() => {
    vi.useFakeTimers()
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    qc = new QueryClient()
    spy = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue(undefined)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('opens once from the snapshot cursor', () => {
    const handle = openEventStream(qc, 41)
    expect(FakeEventSource.instances).toHaveLength(1)
    expect(FakeEventSource.instances[0]?.url).toBe('/api/events?after=41')
    expect(getStreamState()).toBe('connecting')
    FakeEventSource.instances[0].open()
    expect(getStreamState()).toBe('open')
    handle.close()
    expect(getStreamState()).toBe('idle')
  })

  it('refetches settings on a snapshot event but not on review progress', () => {
    const handle = openEventStream(qc, 0)
    const es = FakeEventSource.instances[0]
    es.open()

    es.emit(1, { type: 'review', id: 'r1' })
    vi.advanceTimersByTime(200)
    expect(settingsCalls(spy)).toHaveLength(0)

    es.emit(2, { type: 'snapshot' })
    es.emit(3, { type: 'snapshot' })
    vi.advanceTimersByTime(200)
    expect(settingsCalls(spy)).toHaveLength(1)
    handle.close()
  })

  it('coalesces a burst into one refetch per affected query', () => {
    const handle = openEventStream(qc, 0)
    const es = FakeEventSource.instances[0]
    es.open()
    for (let i = 1; i <= 20; i++) {
      es.emit(i, { type: 'review', id: 'r1' })
    }
    es.emit(21, { type: 'review', id: 'r2' })
    expect(spy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(200)
    const calls = spy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey))
    expect(calls.filter((k) => k === JSON.stringify(keys.snapshot))).toHaveLength(1)
    expect(calls).toContain(JSON.stringify(keys.review('r1')))
    expect(calls).toContain(JSON.stringify(keys.review('r2')))
    handle.close()
  })

  it('ignores duplicate or replayed event ids', () => {
    const handle = openEventStream(qc, 5)
    const es = FakeEventSource.instances[0]
    es.open()
    es.emit(5, { type: 'review', id: 'old' })
    es.emit(4, { type: 'review', id: 'older' })
    es.emit(6, { type: 'review', id: 'new' })
    es.emit(6, { type: 'review', id: 'new' })
    vi.advanceTimersByTime(200)
    const keysSeen = spy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey))
    expect(keysSeen).toContain(JSON.stringify(keys.review('new')))
    expect(keysSeen).not.toContain(JSON.stringify(keys.review('old')))
    expect(keysSeen).not.toContain(JSON.stringify(keys.review('older')))
    handle.close()
  })

  it('always honours a reset by refetching everything', () => {
    const handle = openEventStream(qc, 10)
    const es = FakeEventSource.instances[0]
    es.open()
    es.emit(11, { type: 'reset' })
    vi.advanceTimersByTime(200)
    expect(spy).toHaveBeenCalledWith()
    handle.close()
  })

  it('shows reconnecting, never failure, then converges after the stream returns', () => {
    const handle = openEventStream(qc, 0)
    const es = FakeEventSource.instances[0]
    es.open()
    es.fail(false)
    expect(getStreamState()).toBe('reconnecting')
    es.open() // the browser reconnects on its own
    expect(getStreamState()).toBe('open')
    vi.advanceTimersByTime(200)
    expect(spy).toHaveBeenCalledWith({ queryKey: keys.snapshot })
    handle.close()
  })

  it('retries with backoff when the browser gives up, and reports auth loss', () => {
    const lost = vi.fn()
    const handle = openEventStream(qc, 3, lost)
    FakeEventSource.instances[0].fail(true)
    expect(lost).toHaveBeenCalledTimes(1)
    expect(FakeEventSource.instances).toHaveLength(1)
    vi.advanceTimersByTime(1100)
    expect(FakeEventSource.instances).toHaveLength(2)
    expect(FakeEventSource.instances[1]?.url).toBe('/api/events?after=3')
    handle.close()
  })

  it('ignores frames that are not part of the contract', () => {
    const handle = openEventStream(qc, 0)
    const es = FakeEventSource.instances[0]
    es.open()
    for (const [id, frame] of [
      [1, { type: 'review' }],
      [2, { type: 'review', id: 42 }],
      [3, { type: 'nope' }],
      [4, 'text'],
    ] as const) {
      es.emit(id, frame)
    }
    es.onmessage?.(new MessageEvent('message', { data: '{broken', lastEventId: '5' }))
    vi.advanceTimersByTime(500)
    expect(spy).not.toHaveBeenCalled()
    // A malformed frame must not move the cursor either: a reconnect resumes where valid events ended.
    es.emit(6, { type: 'snapshot' })
    es.fail(true)
    vi.advanceTimersByTime(1100)
    expect(FakeEventSource.instances[1]?.url).toBe('/api/events?after=6')
    handle.close()
  })

  it('stops reconnecting after close', () => {
    const handle = openEventStream(qc, 0)
    FakeEventSource.instances[0].fail(true)
    handle.close()
    vi.advanceTimersByTime(60_000)
    expect(FakeEventSource.instances).toHaveLength(1)
  })
})

describe('createInvalidator', () => {
  it('collapses snapshot and review messages into a single snapshot refetch', () => {
    vi.useFakeTimers()
    const qc = new QueryClient()
    const spy = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue(undefined)
    const inv = createInvalidator(qc, 50)
    for (const message of [{ type: 'snapshot' }, { type: 'review', id: 'x' }] as const) {
      inv.push(message)
    }
    vi.advanceTimersByTime(60)
    const snapshotCalls = spy.mock.calls.filter(
      (c) => JSON.stringify(c[0]) === JSON.stringify({ queryKey: keys.snapshot }),
    )
    expect(snapshotCalls).toHaveLength(1)
    vi.useRealTimers()
  })
})
