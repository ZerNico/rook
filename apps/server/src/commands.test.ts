import { Snapshot } from '@rook/core/schemas'
import type { Review } from '@rook/core'
import { Effect, Schema } from 'effect'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hostActions } from './db/schema'
import type { Running } from './server'
import {
  Client,
  FAKE_KEY,
  newState,
  pr,
  removeDir,
  sha,
  startTest,
  tempDir,
  testConfig,
} from './testing'
import type { FakeState } from './testing'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

const launch = async (dir: string, state: FakeState) => {
  const running = await startTest(testConfig(dir), state)
  let stopped = false
  const stop = async () => {
    if (!stopped) {
      stopped = true
      await running.stop()
    }
  }
  cleanups.push(stop)
  return Object.assign(running, { stop })
}

const ready = async (
  state = newState(),
  options: { publish?: boolean; provider?: boolean } = {},
) => {
  const dir = tempDir()
  cleanups.push(() => removeDir(dir))
  const running = await launch(dir, state)
  const client = new Client(running.url)
  const setupToken = readFileSync(join(dir, 'setup-token'), 'utf8').trim()
  expect(
    (
      await client.post('/api/setup', {
        token: setupToken,
        username: 'operator',
        password: 'correct horse battery',
      })
    ).status,
  ).toBe(200)
  expect((await client.post('/api/github', { appId: '12345', privateKey: FAKE_KEY })).status).toBe(
    200,
  )
  if (options.provider !== false) {
    const provider = await client.post('/api/providers', {
      name: 'Local',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'synthetic',
      apiKey: 'sk-test-synthetic-key',
    })
    expect(provider.status).toBe(200)
  }
  expect((await client.post('/api/github/sync')).status).toBe(200)
  const publish = options.publish ?? true
  expect((await client.patch('/api/repositories/101', { enabled: true, publish })).status).toBe(200)
  return { dir, running, client, state }
}

const poll = (running: Running) => Effect.runPromise(running.rook.pollOnce)
const flush = (running: Running) => Effect.runPromise(running.rook.flushActions())
const drain = async (running: Running) => {
  while (await Effect.runPromise(running.rook.runNext)) {
    // run until the queue is empty
  }
}
const reviews = async (client: Client): Promise<Array<Review>> =>
  Schema.decodeUnknownSync(Snapshot)((await client.get('/api/snapshot')).json).reviews
const actions = (running: Running) => Effect.runPromise(running.store.db.select().from(hostActions))
const now = () => new Date().toISOString()
const command = (id: string, kind: FakeState['commands'][number]['kind'], number = 5) => ({
  id,
  number,
  createdAt: now(),
  kind,
})

describe('pull request commands', () => {
  it('pauses automatic reviews durably, replies once and catches up on resume', async () => {
    const { dir, running, client, state } = await ready()
    // A queued automatic review is cancelled by the pause, so nothing is spent on it.
    await poll(running)
    expect((await reviews(client))[0].phase).toBe('queued')
    state.commands = [command('c1', 'pause')]
    await poll(running)
    expect((await reviews(client))[0].phase).toBe('cancelled')
    await flush(running)
    expect(state.comments.map((c) => c.body)).toEqual([
      'Automatic reviews are paused on this pull request. Comment `/rook resume` to turn them back on.',
    ])
    // Replaying the same comment does nothing, and a new push stays unreviewed.
    state.pulls = [pr(5, 3)]
    await poll(running)
    await flush(running)
    expect(state.comments).toHaveLength(1)
    expect(await reviews(client)).toHaveLength(1)

    // The pause survives a restart.
    await running.stop()
    const again = await launch(dir, state)
    await poll(again)
    expect((await Effect.runPromise(again.store.snapshot(10))).reviews).toHaveLength(1)

    // A second pause request gets its own short answer.
    state.commands = [command('c1', 'pause'), command('c2', 'pause')]
    await poll(again)
    state.commands = [command('c3', 'resume')]
    await poll(again)
    await flush(again)
    const listed = await Effect.runPromise(again.store.snapshot(10))
    expect(listed.reviews.map((r) => [r.pr.headSha, r.phase])).toEqual([
      [sha(3), 'queued'],
      [sha(2), 'cancelled'],
    ])
    expect(state.comments.slice(1).map((c) => c.body)).toEqual([
      'Automatic reviews are already paused on this pull request.',
      'Automatic reviews are back on. Rook queued a review of `0000000`.',
    ])
    // Resuming again is a no op with a plain answer.
    state.commands = [command('c4', 'resume')]
    await poll(again)
    await flush(again)
    expect(state.comments.at(-1)?.body).toBe(
      'Automatic reviews are already on for this pull request.',
    )
  })

  it('resumes the same revision after a pause released its run key', async () => {
    const { running, client, state } = await ready()
    await poll(running)
    state.commands = [command('p', 'pause')]
    await poll(running)
    state.commands = [command('r', 'resume')]
    await poll(running)
    const listed = await reviews(client)
    expect(listed.map((r) => r.phase)).toEqual(['queued', 'cancelled'])
    expect(new Set(listed.map((r) => r.pr.headSha))).toEqual(new Set([sha(2)]))
  })

  it('lets review reuse automatic history but never full review', async () => {
    const { running, client, state } = await ready()
    await poll(running)
    await drain(running)
    state.pulls = [pr(5, 3)]
    state.commands = [command('r1', 'review')]
    await poll(running)
    await drain(running)
    state.commands = [command('f1', 'full-review')]
    await poll(running)
    await drain(running)
    const [first, second, third] = state.reviews
    expect(first.reuseBaseline).toBe(false)
    expect(second.reuseBaseline).toBe(true)
    expect(second.baseline?.head).toBe(sha(2))
    expect(third.reuseBaseline).toBe(false)
    expect(third.baseline).toBeUndefined()
    // The request covered this revision, so no second automatic run is queued for it.
    expect((await reviews(client)).map((r) => r.pr.headSha)).toEqual([sha(3), sha(3), sha(2)])
    await flush(running)
    expect(state.comments.map((c) => c.body)).toEqual([
      'Rook queued a review of `0000000`.',
      'Rook queued a full review of `0000000`. It starts from scratch and doesn’t reuse earlier results.',
    ])
  })

  it('stays silent on private repositories and refuses resolve there', async () => {
    const { running, client, state } = await ready(newState(), { publish: false })
    state.commands = [command('h', 'help'), command('x', 'resolve'), command('p', 'pause')]
    await poll(running)
    await flush(running)
    expect(state.comments).toEqual([])
    expect(await actions(running)).toEqual([])
    expect(await reviews(client)).toEqual([])
  })

  it('answers help and pause without a model, and says why a review could not start', async () => {
    const { running, state } = await ready(newState(), { provider: false })
    state.commands = [command('h', 'help'), command('r', 'review')]
    await poll(running)
    await flush(running)
    expect(state.comments[0].body).toContain(
      '`/rook full review` reviews every change from scratch.',
    )
    expect(state.comments[0].body).toContain('You can write `@rook-test-app` instead of `/rook`.')
    expect(state.comments[1].body).toBe(
      'Rook couldn’t start a review because no model is set up yet.',
    )
    expect(state.reviews).toHaveLength(0)
  })

  it('ignores commands on drafts and forks without a reply', async () => {
    const { running, state } = await ready()
    state.pulls = [pr(6, 3, { draft: true }), pr(7, 4, { fork: true })]
    state.commands = [command('d', 'pause', 6), command('f', 'review', 7)]
    await poll(running)
    await flush(running)
    expect(state.comments).toEqual([])
    expect(state.reviews).toEqual([])
  })

  it('looks up a reply after a lost answer and a restart, and never posts it twice', async () => {
    const { dir, running, state } = await ready()
    state.commands = [command('h', 'help')]
    // The request reaches GitHub, but the answer is lost.
    state.commentImpl = async (write, delivery) => {
      if (delivery.reconcileOnly) {
        return undefined
      }
      await delivery.beforeWrite()
      state.comments.push({ ...write, id: '77' })
      return { status: 'missing' }
    }
    await poll(running)
    await flush(running)
    expect((await actions(running))[0]).toMatchObject({ state: 'sending' })
    await running.stop()
    state.commentImpl = undefined
    const again = await launch(dir, state)
    // The lookup waits a minute for GitHub's lists to catch up.
    await Effect.runPromise(again.rook.flushActions(Date.now() + 120_000))
    expect(await actions(again)).toEqual([
      expect.objectContaining({ state: 'done', remoteId: '77' }),
    ])
    expect(state.comments).toHaveLength(1)
  })

  it('gives up quietly after a few lookups instead of guessing', async () => {
    const { running, state } = await ready()
    state.commands = [command('h', 'help')]
    state.commentImpl = async (_write, delivery) => {
      if (!delivery.reconcileOnly) {
        await delivery.beforeWrite()
      }
      return { status: 'missing' }
    }
    await poll(running)
    for (let i = 0; i < 8; i++) {
      await Effect.runPromise(running.rook.flushActions(Date.now() + i * 3_600_000))
    }
    expect(await actions(running)).toEqual([
      expect.objectContaining({ state: 'uncertain', reason: 'unconfirmed' }),
    ])
    expect(state.comments).toEqual([])
  })

  it('waits out GitHub trouble before any write, honouring its retry time, for up to a day', async () => {
    const { running, state } = await ready()
    state.commands = [command('h', 'help')]
    // A read before the write hits a rate limit that asks for 30 minutes.
    state.commentImpl = async () => {
      throw Object.assign(new Error('rate limited'), { retryAfterMs: 30 * 60_000 })
    }
    await poll(running)
    const start = Date.now()
    await Effect.runPromise(running.rook.flushActions(start))
    const [waiting] = await actions(running)
    expect(waiting).toMatchObject({ state: 'ready' })
    expect(waiting.dueAt).toBeGreaterThanOrEqual(start + 30 * 60_000)
    // Twenty hours of trouble later it is still waiting, not failed.
    for (let hour = 1; hour <= 20; hour++) {
      await Effect.runPromise(running.rook.flushActions(start + hour * 3_600_000))
    }
    expect((await actions(running))[0]).toMatchObject({ state: 'ready' })
    // Once GitHub answers again, the reply goes out once.
    state.commentImpl = undefined
    await Effect.runPromise(running.rook.flushActions(start + 21 * 3_600_000))
    expect((await actions(running))[0]).toMatchObject({ state: 'done' })
    expect(state.comments).toHaveLength(1)
  })

  it('stops retrying a write GitHub keeps refusing for its rate limit after a day', async () => {
    const { running, state } = await ready()
    state.commands = [command('h', 'help')]
    state.commentImpl = async (_write, delivery) => {
      await delivery.beforeWrite()
      return { status: 'retry', retryAfterMs: 1000 }
    }
    await poll(running)
    const start = Date.now()
    for (let hour = 0; hour <= 30; hour++) {
      await Effect.runPromise(running.rook.flushActions(start + hour * 3_600_000))
    }
    expect(await actions(running)).toEqual([
      expect.objectContaining({ state: 'failed', reason: 'expired' }),
    ])
  })

  it('never posts a review a pause stopped just before it started publishing', async () => {
    const { running, client, state } = await ready()
    await poll(running)
    // The pause lands after the worker last looked at the cancel flag, right before posting.
    const original = running.store.newerReviewExists
    let paused = false
    running.store.newerReviewExists = (row) =>
      Effect.gen(function* () {
        if (!paused) {
          paused = true
          state.commands = [command('p', 'pause')]
          yield* Effect.promise(() => poll(running))
        }
        return yield* original(row)
      })
    await drain(running)
    running.store.newerReviewExists = original
    expect(state.published).toEqual([])
    expect((await reviews(client)).map((r) => r.phase)).toEqual(['cancelled'])
    // Resuming reviews that head once, and only that review posts.
    state.commands = [command('r', 'resume')]
    await poll(running)
    await drain(running)
    expect(state.published).toHaveLength(1)
  })

  it('forgets paused pull requests when the repository goes manual', async () => {
    const { running, client, state } = await ready()
    state.commands = [command('p', 'pause')]
    await poll(running)
    expect(await Effect.runPromise(running.store.paused('101', 5))).toBe(true)
    await client.patch('/api/repositories/101', { enabled: false, publish: false })
    expect(await Effect.runPromise(running.store.paused('101', 5))).toBe(false)
  })
})
