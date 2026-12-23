import { ArchivePage, Review as ReviewSchema } from '@rook/core/schemas'
import type { ReviewResult } from '@rook/core'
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
  result,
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

const ready = async (state = newState(), publish = true) => {
  const dir = tempDir()
  cleanups.push(() => removeDir(dir))
  const running = await launch(dir, state)
  const client = new Client(running.url)
  const token = readFileSync(join(dir, 'setup-token'), 'utf8').trim()
  await client.post('/api/setup', {
    token,
    username: 'operator',
    password: 'correct horse battery',
  })
  await client.post('/api/github', { appId: '12345', privateKey: FAKE_KEY })
  await client.post('/api/providers', {
    name: 'Local',
    baseUrl: 'http://127.0.0.1:9/v1',
    model: 'synthetic',
    apiKey: 'sk-test-synthetic-key',
  })
  await client.post('/api/github/sync')
  expect((await client.patch('/api/repositories/101', { enabled: true, publish })).status).toBe(200)
  return { dir, running, client, state }
}

const poll = (running: Running) => Effect.runPromise(running.rook.pollOnce)
const flush = (running: Running, time = Date.now()) =>
  Effect.runPromise(running.rook.flushActions(time))
const drain = async (running: Running) => {
  while (await Effect.runPromise(running.rook.runNext)) {
    // run until the queue is empty
  }
}
const actions = (running: Running) => Effect.runPromise(running.store.db.select().from(hostActions))
const detail = async (client: Client, id: string) =>
  Schema.decodeUnknownSync(ReviewSchema)((await client.get(`/api/reviews/${id}`)).json)

const THREAD = {
  id: 'T_1',
  rootId: '501',
  fingerprint: 'fp:Null dereference',
  createdAt: '2026-01-01T00:00:00.000Z',
  resolved: false,
  replies: [],
}

/** A follow-up on the next push that verified the earlier finding as fixed in code it read. */
type FollowUpEntry = NonNullable<ReviewResult['followUp']>['findings'][number]
const ADDRESSED: FollowUpEntry = {
  path: 'src/a.ts',
  line: 3,
  title: 'Null dereference',
  status: 'addressed',
}

/**
 * A follow-up on the next push. By default it verified the earlier finding at line 3 as fixed
 * in code it read. `proven` lists the follow-up indexes that get a proof.
 */
const verified = (
  state: FakeState,
  proof = true,
  findings: Array<FollowUpEntry> = [ADDRESSED],
  proven: Array<number> = [0],
) => {
  state.reviewImpl = async (input) => {
    const followUp: ReviewResult['followUp'] = {
      previousId: 'earlier',
      head: sha(2),
      changedFiles: 1,
      impactedFiles: 1,
      reusedFiles: 0,
      findings,
    }
    if (proof) {
      input.onProofs?.({
        previousId: 'earlier',
        previousHead: sha(2),
        head: input.head,
        findings: proven.map((index) => ({
          index,
          path: findings[index].path,
          line: findings[index].line,
          title: findings[index].title,
          verifiedPath: 'src/a.ts',
          verifiedLine: 4,
        })),
      })
    }
    return { ...result(true), findings: [], followUp }
  }
}

/** First push posts the finding, the second push verifies it as fixed. Returns the second review. */
const twoPushes = async (
  running: Running,
  state: FakeState,
  proof = true,
  findings?: Array<FollowUpEntry>,
  proven?: Array<number>,
) => {
  await poll(running)
  await drain(running)
  state.threads = [{ ...THREAD, replies: [] }]
  state.pulls = [pr(5, 3)]
  verified(state, proof, findings, proven)
  await poll(running)
  await drain(running)
  const snapshot = await Effect.runPromise(running.store.snapshot(10))
  return snapshot.reviews[0]
}

describe('resolving addressed findings', () => {
  it('replies where the fix was verified, then resolves, once', async () => {
    const { dir, running, client, state } = await ready()
    const second = await twoPushes(running, state)
    expect(second.phase).toBe('completed')
    expect((await detail(client, second.id)).threads).toEqual([{ index: 0, state: 'waiting' }])
    await flush(running)
    await flush(running)
    expect(state.threads[0].replies.map((r) => r.body)).toEqual([
      `Rook verified the fix in \`src/a.ts\` line 4 at ${sha(3)}.`,
    ])
    expect(state.threads[0].resolved).toBe(true)
    expect((await detail(client, second.id)).threads).toEqual([{ index: 0, state: 'resolved' }])
    // A restart replays nothing.
    await running.stop()
    const again = await launch(dir, state)
    await flush(again, Date.now() + 3_600_000)
    expect(state.threadWrites).toEqual(['reply:T_1', 'resolve:T_1'])
  })

  it('counts a posted comment as fixed only after a later review verified it', async () => {
    const { running, client, state } = await ready()
    const history = async (query = '') =>
      Schema.decodeUnknownSync(ArchivePage)(
        (await client.get(`/api/repositories/101/reviews${query}`)).json,
      ).fixes
    expect(await history()).toBeUndefined()
    await poll(running)
    await drain(running)
    expect(await history()).toEqual({ days: 90, posted: 1, fixed: 0, open: 0 })
    state.pulls = [pr(5, 3)]
    verified(state)
    await poll(running)
    await drain(running)
    expect(await history()).toEqual({ days: 90, posted: 1, fixed: 1, open: 0 })
    expect(await history('?q=5')).toBeUndefined()
  })

  it('looks up a reply after a lost answer and a restart, then resolves without replying twice', async () => {
    const { dir, running, state } = await ready()
    await twoPushes(running, state)
    state.threadImpl = async (kind, guard, delivery) => {
      if (kind !== 'reply' || delivery.reconcileOnly) {
        return undefined
      }
      await delivery.beforeWrite()
      state.threads[0].replies.push({ key: guard.key, body: 'landed' })
      return { status: 'missing' }
    }
    await flush(running)
    expect((await actions(running))[0]).toMatchObject({ state: 'sending', step: 'reply' })
    await running.stop()
    state.threadImpl = undefined
    const again = await launch(dir, state)
    await flush(again, Date.now() + 120_000)
    await flush(again, Date.now() + 120_000)
    expect(state.threads[0].replies).toHaveLength(1)
    expect(state.threads[0].resolved).toBe(true)
    expect(state.threadWrites).toEqual(['resolve:T_1'])
  })

  it('waits when GitHub can’t list threads instead of giving up', async () => {
    const { running, state } = await ready()
    await twoPushes(running, state)
    state.threadsError = Object.assign(new Error('secondary rate limit'), { retryAfterMs: 120_000 })
    const start = Date.now()
    for (let i = 0; i < 10; i++) {
      await flush(running, start + i * 3_600_000)
    }
    expect((await actions(running))[0]).toMatchObject({ state: 'ready' })
    state.threadsError = undefined
    await flush(running, start + 11 * 3_600_000)
    await flush(running, start + 11 * 3_600_000)
    expect(state.threads[0].resolved).toBe(true)
  })

  it('keeps a confirmed reply when GitHub refuses to resolve', async () => {
    const { running, client, state } = await ready()
    const second = await twoPushes(running, state)
    state.threads[0].denyResolve = true
    await flush(running)
    await flush(running)
    expect(state.threads[0].replies).toHaveLength(1)
    expect(state.threads[0].resolved).toBe(false)
    expect((await detail(client, second.id)).threads).toEqual([
      { index: 0, state: 'replied', reason: 'denied' },
    ])
  })

  it('leaves a disputed thread open and writes nothing', async () => {
    const { running, client, state } = await ready()
    const second = await twoPushes(running, state)
    state.threads[0].disputed = true
    await flush(running)
    expect(state.threadWrites).toEqual([])
    expect((await detail(client, second.id)).threads).toEqual([
      { index: 0, state: 'open', reason: 'disputed' },
    ])
  })

  it('needs proof from the recheck, not just an addressed status', async () => {
    const { running, state } = await ready()
    await twoPushes(running, state, false)
    await flush(running)
    expect(await actions(running)).toEqual([])
    expect(state.threadWrites).toEqual([])
  })

  it('does nothing when the switch is off, on private repositories or while paused', async () => {
    const off = await ready()
    expect(
      (
        await off.client.patch('/api/repositories/101/thread-resolution', {
          resolveAddressed: false,
        })
      ).json.resolveAddressed,
    ).toBe(false)
    await twoPushes(off.running, off.state)
    await flush(off.running)
    expect(await actions(off.running)).toEqual([])

    const quiet = await ready(newState(), false)
    expect(
      (
        await quiet.client.patch('/api/repositories/101/thread-resolution', {
          resolveAddressed: true,
        })
      ).status,
    ).toBe(409)
    await twoPushes(quiet.running, quiet.state)
    await flush(quiet.running)
    expect(await actions(quiet.running)).toEqual([])

    const paused = await ready()
    await twoPushes(paused.running, paused.state)
    paused.state.commands = [
      { id: 'p', number: 5, createdAt: new Date().toISOString(), kind: 'pause' },
    ]
    await poll(paused.running)
    await flush(paused.running)
    expect(paused.state.threadWrites).toEqual([])
    expect((await actions(paused.running)).find((a) => a.kind === 'address')).toMatchObject({
      state: 'skipped',
      reason: 'paused',
    })
  })

  it('leaves a finding alone when it can’t be matched to exactly one thread', async () => {
    const { running, client, state } = await ready()
    state.publishReceipt = () => ({
      inline: [
        { path: 'src/a.ts', line: 3, title: 'Null dereference', fingerprint: 'one' },
        { path: 'src/a.ts', line: 3, title: 'Null  dereference!', fingerprint: 'two' },
      ],
    })
    const second = await twoPushes(running, state)
    await flush(running)
    expect(state.threadWrites).toEqual([])
    expect((await detail(client, second.id)).threads).toEqual([
      { index: 0, state: 'open', reason: 'unmatched' },
    ])
  })
})

describe('matching a verified fix to its thread', () => {
  // The first push posted one thread, for "Null dereference" at src/a.ts line 3.
  const at200: FollowUpEntry = { ...ADDRESSED, line: 200 }

  it('never resolves the thread of another finding with the same title', async () => {
    const { running, client, state } = await ready()
    const second = await twoPushes(
      running,
      state,
      true,
      [{ ...ADDRESSED, status: 'still-present' }, at200],
      [1],
    )
    await flush(running)
    expect(state.threadWrites).toEqual([])
    expect((await detail(client, second.id)).threads).toEqual([
      { index: 1, state: 'open', reason: 'unmatched' },
    ])
  })

  it('stays away when two earlier findings share a path and title, even if both are fixed', async () => {
    const { running, state } = await ready()
    await twoPushes(running, state, true, [ADDRESSED, at200], [0, 1])
    await flush(running)
    expect(state.threadWrites).toEqual([])
  })

  it('needs the earlier finding’s line to match the posted thread', async () => {
    const { running, state } = await ready()
    await twoPushes(running, state, true, [at200], [0])
    await flush(running)
    expect(state.threadWrites).toEqual([])
  })
})

describe('threads a person reopened', () => {
  it('never resolves a thread again that /rook resolve closed and a person reopened', async () => {
    const { running, client, state } = await ready()
    await poll(running)
    await drain(running)
    state.threads = [{ ...THREAD, replies: [] }]
    state.commands = [{ id: 'r', number: 5, createdAt: new Date().toISOString(), kind: 'resolve' }]
    await poll(running)
    for (let i = 0; i < 3; i++) {
      await flush(running)
    }
    expect(state.threadWrites).toEqual(['resolve:T_1'])
    // A person reopens it. The next push verifies the fix, but Rook leaves it alone.
    state.threads[0].resolved = false
    state.commands = []
    state.pulls = [pr(5, 3)]
    verified(state)
    await poll(running)
    await drain(running)
    await flush(running)
    await flush(running)
    expect(state.threadWrites).toEqual(['resolve:T_1'])
    const second = (await Effect.runPromise(running.store.snapshot(10))).reviews[0]
    expect((await detail(client, second.id)).threads).toEqual([
      { index: 0, state: 'open', reason: 'reopened' },
    ])
  })

  it('leaves a reopened thread out of a later /rook resolve and says so', async () => {
    const { dir, running, state } = await ready()
    await twoPushes(running, state)
    await flush(running)
    await flush(running)
    expect(state.threads[0].resolved).toBe(true)
    state.threads[0].resolved = false
    // Rook remembers what it resolved across a restart.
    await running.stop()
    const again = await launch(dir, state)
    state.commands = [{ id: 'r', number: 5, createdAt: new Date().toISOString(), kind: 'resolve' }]
    await poll(again)
    for (let i = 0; i < 3; i++) {
      await flush(again)
    }
    expect(state.threadWrites).toEqual(['reply:T_1', 'resolve:T_1'])
    expect(state.comments.map((c) => c.body)).toEqual([
      'Rook resolved 0 threads. 1 thread stays open because someone reopened it after Rook resolved it.',
    ])
  })
})

describe('the resolve command', () => {
  it('resolves the open Rook threads that existed when it was asked and counts them', async () => {
    const { running, state } = await ready()
    const asked = new Date().toISOString()
    state.threads = [
      { ...THREAD, id: 'A', rootId: '1', replies: [] },
      { ...THREAD, id: 'B', rootId: '2', replies: [], denyResolve: true },
      { ...THREAD, id: 'C', rootId: '3', replies: [], resolved: true },
      { ...THREAD, id: 'D', rootId: '4', replies: [], createdAt: '2099-01-01T00:00:00.000Z' },
    ]
    state.commands = [{ id: 'r', number: 5, createdAt: asked, kind: 'resolve' }]
    await poll(running)
    for (let i = 0; i < 6; i++) {
      await flush(running)
    }
    expect(state.threadWrites).toEqual(['resolve:A', 'resolve:B'])
    expect(state.comments.map((c) => c.body)).toEqual([
      'Rook resolved 1 thread. GitHub didn’t let Rook resolve 1 thread, so it stays open.',
    ])
  })

  it('says so when there is nothing to resolve', async () => {
    const { running, state } = await ready()
    state.commands = [{ id: 'r', number: 5, createdAt: new Date().toISOString(), kind: 'resolve' }]
    await poll(running)
    for (let i = 0; i < 3; i++) {
      await flush(running)
    }
    expect(state.comments.map((c) => c.body)).toEqual([
      'There are no open Rook threads on this pull request.',
    ])
  })

  it('sends a resolve later when nothing went out the first time', async () => {
    const { running, state } = await ready()
    state.threads = [{ ...THREAD, id: 'A', rootId: '1', replies: [] }]
    state.commands = [{ id: 'r', number: 5, createdAt: new Date().toISOString(), kind: 'resolve' }]
    state.threadImpl = async (_kind, _guard, delivery) => {
      await delivery.beforeWrite()
      return { status: 'retry' }
    }
    await poll(running)
    await flush(running)
    await flush(running)
    expect(state.threads[0].resolved).toBe(false)
    state.threadImpl = undefined
    for (let i = 1; i < 5; i++) {
      await flush(running, Date.now() + i * 600_000)
    }
    expect(state.threadWrites).toEqual(['resolve:A'])
    expect(state.comments.map((c) => c.body)).toEqual(['Rook resolved 1 thread.'])
  })

  it('counts a resolve that may have gone out as unconfirmed after a restart', async () => {
    const { dir, running, state } = await ready()
    state.threads = [{ ...THREAD, id: 'A', rootId: '1', replies: [] }]
    state.commands = [{ id: 'r', number: 5, createdAt: new Date().toISOString(), kind: 'resolve' }]
    state.threadImpl = async (_kind, _guard, delivery) => {
      if (delivery.reconcileOnly) {
        return undefined
      }
      await delivery.beforeWrite()
      throw new Error('connection reset')
    }
    await poll(running)
    await flush(running)
    await flush(running)
    await running.stop()
    state.threadImpl = undefined
    const again = await launch(dir, state)
    // Looked up a few times over several minutes, never sent again.
    for (let i = 1; i < 10; i++) {
      await flush(again, Date.now() + i * 120_000)
    }
    expect(state.threadWrites).toEqual([])
    expect(state.comments.map((c) => c.body)).toEqual([
      'Rook resolved 0 threads. Rook couldn’t confirm 1 thread. Check it on GitHub.',
    ])
  })
})
