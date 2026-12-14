/* eslint-disable typescript/no-unsafe-type-assertion, typescript/no-unsafe-return -- assertions over parsed JSON responses */
// Opt-in automatic continuation of private previews within a total token budget.
// Synthetic repositories and a stub reviewer only; no inference, network or GitHub writes.
import type { ReviewResult } from '@rook/core'
import { Effect } from 'effect'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ReviewCheckpoint } from '@rook/reviewer'
import { MAX_AUTO_PASSES, autoContinueAfter } from './app'
import type { Running } from './server'
import {
  Client,
  FAKE_KEY,
  newState,
  removeDir,
  result,
  sha,
  startTest,
  tempDir,
  testConfig,
  waitFor,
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

const PASSWORD = 'correct horse battery'

const ready = async (state = newState()) => {
  const dir = tempDir()
  cleanups.push(() => removeDir(dir))
  const running = await launch(dir, state)
  const client = new Client(running.url)
  const token = readFileSync(join(dir, 'setup-token'), 'utf8').trim()
  expect(
    (await client.post('/api/setup', { token, username: 'operator', password: PASSWORD })).status,
  ).toBe(200)
  expect((await client.post('/api/github', { appId: '12345', privateKey: FAKE_KEY })).status).toBe(
    200,
  )
  const provider = await client.post('/api/providers', {
    name: 'Local',
    baseUrl: 'http://127.0.0.1:9/v1',
    model: 'synthetic',
    apiKey: 'sk-test-synthetic-key',
  })
  expect((await client.post('/api/github/sync')).status).toBe(200)
  return { dir, running, client, state, providerId: provider.json.id as string }
}

const restart = async (dir: string, running: Running, state: FakeState) => {
  await running.stop()
  const again = await launch(dir, state)
  const client = new Client(again.url)
  expect(
    (await client.post('/api/login', { username: 'operator', password: PASSWORD })).status,
  ).toBe(200)
  return { running: again, client }
}

const drain = async (running: Running) => {
  while (await Effect.runPromise(running.rook.runNext)) {
    // run until the queue is empty
  }
}

const checkpoint = (
  completed: number,
  lines: number,
  canContinue = true,
  totalFiles = 3,
): ReviewCheckpoint => ({
  version: 1,
  key: 'checkpoint-key-that-must-stay-on-the-server',
  files: completed ? [[0, -completed]] : [],
  completedFiles: completed,
  totalFiles,
  reviewedLines: lines,
  canContinue,
})

interface Pass {
  cp: ReviewCheckpoint
  complete: boolean
  /** Reported input + output tokens of this pass; null means the provider did not report usage. */
  tokens?: number | null
  fail?: boolean
}

const withUsage = (complete: boolean, tokens: number | null): ReviewResult => ({
  ...result(complete),
  usage:
    tokens === null
      ? { inputTokens: null, outputTokens: null, toolCalls: 1 }
      : {
          inputTokens: tokens - Math.floor(tokens / 4),
          outputTokens: Math.floor(tokens / 4),
          toolCalls: 1,
        },
})

const script = (state: FakeState, passes: Array<Pass>) => {
  let call = 0
  state.reviewImpl = async (_input, _signal, options) => {
    const pass = passes[call++]
    if (!pass) {
      throw new Error('unexpected review call')
    }
    if (pass.fail) {
      throw new Error('provider unavailable')
    }
    options.onCheckpoint?.(pass.cp)
    return withUsage(pass.complete, pass.tokens === undefined ? 10_000 : pass.tokens)
  }
}

const start = async (client: Client, providerId: string, maxTotalTokens?: number) => {
  const created = await client.post('/api/reviews', {
    repositoryId: '101',
    number: 5,
    providerId,
    headSha: sha(2),
    ...(maxTotalTokens === undefined ? null : { maxTotalTokens }),
  })
  expect(created.status).toBe(200)
  return created.json
}

const get = async (client: Client, id: string) => (await client.get(`/api/reviews/${id}`)).json

const reviews = async (client: Client) =>
  ((await client.get('/api/snapshot')).json.reviews as Array<any>).toReversed()

describe('automatic continuation policy', () => {
  const auto = { maxTotalTokens: 100_000, usedTokens: 10_000, status: 'active' as const }
  const base = {
    auto,
    usage: { inputTokens: 4000, outputTokens: 1000 },
    complete: false,
    cancelled: false,
    pass: 1,
    resumable: true,
    before: { completedFiles: 1, reviewedLines: 10 },
    after: { completedFiles: 2, reviewedLines: 20 },
  }

  it('adds known spend and continues only with progress, budget and passes left', () => {
    expect(autoContinueAfter(base)).toEqual({ ...auto, usedTokens: 15_000, status: 'active' })
    expect(autoContinueAfter({ ...base, complete: true }).status).toBe('complete')
    expect(autoContinueAfter({ ...base, cancelled: true })).toMatchObject({
      usedTokens: 15_000,
      status: 'stopped',
    })
    // Lines alone are progress; neither files nor lines is not.
    expect(
      autoContinueAfter({ ...base, after: { completedFiles: 1, reviewedLines: 11 } }).status,
    ).toBe('active')
    expect(autoContinueAfter({ ...base, after: base.before }).status).toBe('stalled')
    expect(autoContinueAfter({ ...base, after: undefined }).status).toBe('stalled')
    expect(autoContinueAfter({ ...base, resumable: false }).status).toBe('stalled')
    expect(autoContinueAfter({ ...base, auto: { ...auto, usedTokens: 94_500 } })).toMatchObject({
      usedTokens: 99_500,
      status: 'limit',
    })
    expect(autoContinueAfter({ ...base, pass: MAX_AUTO_PASSES }).status).toBe('limit')
    expect(autoContinueAfter({ ...base, pass: MAX_AUTO_PASSES - 1 }).status).toBe('active')
  })

  it('never continues on unknown or zero usage', () => {
    expect(autoContinueAfter({ ...base, usage: { inputTokens: null, outputTokens: 5 } })).toEqual({
      ...auto,
      usedTokens: null,
      status: 'unknown',
    })
    expect(autoContinueAfter({ ...base, usage: { inputTokens: 0, outputTokens: 0 } })).toEqual({
      ...auto,
      usedTokens: null,
      status: 'unknown',
    })
    expect(autoContinueAfter({ ...base, auto: { ...auto, usedTokens: null } }).status).toBe(
      'unknown',
    )
  })
})

describe('automatic continuation', () => {
  it('is off by default: an incomplete preview waits for the operator', async () => {
    const { client, running, state, providerId } = await ready()
    script(state, [{ cp: checkpoint(1, 10), complete: false }])
    const created = await start(client, providerId)
    expect(created).not.toHaveProperty('autoContinue')
    await drain(running)
    const one = await get(client, created.id)
    expect(one.phase).toBe('incomplete')
    expect(one).not.toHaveProperty('autoContinue')
    expect(one.series).toMatchObject({ canContinue: true })
    expect(await reviews(client)).toHaveLength(1)
    expect(state.reviews).toHaveLength(1)
  })

  it.each([999, 20_000_001, 1.5])('rejects maxTotalTokens %s', async (maxTotalTokens) => {
    const { client, providerId } = await ready()
    const response = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
      maxTotalTokens,
    })
    expect(response.status).toBe(400)
    expect(await reviews(client)).toHaveLength(0)
  })

  it('allows a new bounded grant on continue without reusing or rewriting a settled allowance', async () => {
    const { client, running, state, providerId } = await ready()
    script(state, [
      { cp: checkpoint(1, 10), complete: false, tokens: 30_000 },
      { cp: checkpoint(2, 20), complete: false, tokens: 10_000 },
      { cp: checkpoint(3, 30, false), complete: true, tokens: 10_000 },
    ])
    const parent = await start(client, providerId, 30_000)
    await drain(running)
    const path = `/api/reviews/${parent.id}/continue`
    expect((await client.post(path, { maxTotalTokens: 999 })).status).toBe(400)
    expect((await client.post(path, { maxTotalTokens: 30_000, publish: true })).status).toBe(400)
    const child = (await client.post(path, { maxTotalTokens: 30_000 })).json
    expect(child.autoContinue).toEqual({ maxTotalTokens: 30_000, usedTokens: 0, status: 'active' })
    expect((await client.post(path, { maxTotalTokens: 50_000 })).json.id).toBe(child.id)
    await client.post(`/api/reviews/${parent.id}/cancel`)
    await drain(running)
    expect(state.budgets.map((b) => b.maxTokens)).toEqual([30_000, 30_000, 20_000])
    expect((await get(client, parent.id)).autoContinue).toMatchObject({
      status: 'limit',
      usedTokens: 30_000,
    })
    expect((await get(client, child.id)).autoContinue).toMatchObject({
      status: 'complete',
      usedTokens: 20_000,
    })
    expect(state.published).toHaveLength(0)
  })

  it('runs passes until complete, caps each pass by what is left and persists cumulative spend', async () => {
    const { client, running, state, providerId } = await ready()
    expect((await client.patch('/api/settings', { maxTokens: 50_000 })).status).toBe(200)
    script(state, [
      { cp: checkpoint(1, 10), complete: false, tokens: 20_000 },
      { cp: checkpoint(2, 25), complete: false, tokens: 20_000 },
      { cp: checkpoint(3, 31, false), complete: true, tokens: 15_000 },
    ])
    const created = await start(client, providerId, 60_000)
    expect(created.autoContinue).toEqual({
      maxTotalTokens: 60_000,
      usedTokens: 0,
      status: 'active',
    })
    await drain(running)
    expect(state.budgets.map((b) => b.maxTokens)).toEqual([50_000, 40_000, 20_000])
    const all = await reviews(client)
    expect(all.map((r) => r.phase)).toEqual(['incomplete', 'incomplete', 'completed'])
    for (const r of all) {
      // Every pass shows the chain's final spend and status; all stay private manual previews.
      expect(r.autoContinue).toEqual({
        maxTotalTokens: 60_000,
        usedTokens: 55_000,
        status: 'complete',
      })
      expect(r.preview).toBe(true)
    }
    const last = await get(client, all[2].id)
    expect(last.series).toMatchObject({ pass: 3, previousId: all[1].id, canContinue: false })
    expect(state.options.map((o) => o.resume?.completedFiles)).toEqual([undefined, 1, 2])
    expect(state.published).toHaveLength(0)
    expect(JSON.stringify(await client.get('/api/snapshot'))).not.toContain('checkpoint-key')
  })

  it('stops at the budget limit; an explicit continuation then runs once without cascading', async () => {
    const { client, running, state, providerId } = await ready()
    script(state, [
      { cp: checkpoint(1, 10), complete: false, tokens: 20_000 },
      // Reported usage may overshoot the per-pass cap slightly; the total is still exact.
      { cp: checkpoint(2, 20), complete: false, tokens: 10_500 },
      { cp: checkpoint(3, 30), complete: false, tokens: 5000 },
    ])
    const root = (await start(client, providerId, 30_000)).id as string
    await drain(running)
    expect(state.budgets.map((b) => b.maxTokens)).toEqual([30_000, 10_000])
    const [one, two] = await reviews(client)
    expect(two.autoContinue).toEqual({
      maxTotalTokens: 30_000,
      usedTokens: 30_500,
      status: 'limit',
    })
    expect(one.autoContinue).toEqual(two.autoContinue)
    expect(one.id).toBe(root)
    const detail = await get(client, two.id)
    expect(detail.phase).toBe('incomplete')
    expect(detail.series.canContinue).toBe(true)

    const manual = await client.post(`/api/reviews/${two.id}/continue`)
    expect(manual.status).toBe(200)
    expect(manual.json).not.toHaveProperty('autoContinue')
    await drain(running)
    expect(state.reviews).toHaveLength(3)
    // The explicit pass used the ordinary per-pass budget and queued nothing on its own.
    expect(state.budgets[2]?.maxTokens).toBe(4_000_000)
    expect((await get(client, manual.json.id)).phase).toBe('incomplete')
    expect(await reviews(client)).toHaveLength(3)
    expect((await get(client, two.id)).autoContinue.status).toBe('limit')
  })

  it.each([
    ['no progress', { cp: checkpoint(1, 10), complete: false }, 'stalled', 20_000],
    ['no cursor', { cp: checkpoint(2, 20, false), complete: false }, 'stalled', 20_000],
    ['unknown usage', { cp: checkpoint(2, 20), complete: false, tokens: null }, 'unknown', null],
    ['zero usage', { cp: checkpoint(2, 20), complete: false, tokens: 0 }, 'unknown', null],
  ] as const)('stops without retrying on %s', async (_name, second, status, used) => {
    const { client, running, state, providerId } = await ready()
    script(state, [{ cp: checkpoint(1, 10), complete: false }, second])
    await start(client, providerId, 1_000_000)
    await drain(running)
    const all = await reviews(client)
    expect(all).toHaveLength(2)
    expect(state.reviews).toHaveLength(2)
    for (const r of all) {
      expect(r.autoContinue).toEqual({ maxTotalTokens: 1_000_000, usedTokens: used, status })
    }
  })

  it('does not retry a failed pass, and reports its spend as unknown', async () => {
    const { client, running, state, providerId } = await ready()
    script(state, [
      { cp: checkpoint(1, 10), complete: false },
      { cp: checkpoint(2, 20), complete: false, fail: true },
    ])
    await start(client, providerId, 1_000_000)
    await drain(running)
    const [one, two] = await reviews(client)
    expect(two.phase).toBe('failed')
    expect(state.reviews).toHaveLength(2)
    expect(two.autoContinue).toEqual({
      maxTotalTokens: 1_000_000,
      usedTokens: null,
      status: 'stopped',
    })
    expect(one.autoContinue).toEqual(two.autoContinue)
    // The operator is not stranded: the earlier pass can still be continued by hand.
    expect((await get(client, one.id)).series.canContinue).toBe(true)
  })

  it(`stops after ${MAX_AUTO_PASSES} passes`, async () => {
    const { client, running, state, providerId } = await ready()
    const total = MAX_AUTO_PASSES + 5
    script(
      state,
      Array.from({ length: total }, (_, i) => ({
        cp: checkpoint(i + 1, (i + 1) * 10, true, total),
        complete: false,
        tokens: 1000,
      })),
    )
    await start(client, providerId, 20_000_000)
    await drain(running)
    expect(state.reviews).toHaveLength(MAX_AUTO_PASSES)
    const all = await reviews(client)
    expect(all).toHaveLength(MAX_AUTO_PASSES)
    expect(all.at(-1).autoContinue).toEqual({
      maxTotalTokens: 20_000_000,
      usedTokens: MAX_AUTO_PASSES * 1000,
      status: 'limit',
    })
  })

  it('does not carry the budget into a retry', async () => {
    const { client, running, state, providerId } = await ready()
    script(state, [{ cp: checkpoint(3, 30, false), complete: true }])
    const root = (await start(client, providerId, 100_000)).id as string
    await drain(running)
    expect((await get(client, root)).autoContinue).toEqual({
      maxTotalTokens: 100_000,
      usedTokens: 10_000,
      status: 'complete',
    })
    script(state, [{ cp: checkpoint(1, 10), complete: false }])
    const retry = await client.post(`/api/reviews/${root}/retry`)
    expect(retry.status).toBe(200)
    expect(retry.json).not.toHaveProperty('autoContinue')
    await drain(running)
    expect(await reviews(client)).toHaveLength(2)
  })

  it('resolves explicit and repeated continue requests to the automatically queued pass', async () => {
    const { dir, client, running, state, providerId } = await ready()
    script(state, [
      { cp: checkpoint(1, 10), complete: false },
      { cp: checkpoint(3, 30, false), complete: true },
    ])
    const root = (await start(client, providerId, 100_000)).id as string
    expect(await Effect.runPromise(running.rook.runNext)).toBe(true)
    const [, queued] = await reviews(client)
    expect(queued.phase).toBe('queued')
    const answers = await Promise.all(
      Array.from({ length: 4 }, () => client.post(`/api/reviews/${root}/continue`)),
    )
    expect(new Set(answers.map((a) => a.json.id))).toEqual(new Set([queued.id]))
    // The queued pass survives a restart with its recorded starting spend: no double charge.
    const next = await restart(dir, running, state)
    expect((await get(next.client, queued.id)).autoContinue).toEqual({
      maxTotalTokens: 100_000,
      usedTokens: 10_000,
      status: 'active',
    })
    await drain(next.running)
    expect(state.reviews).toHaveLength(2)
    expect(state.budgets[1]?.maxTokens).toBe(90_000)
    const all = await reviews(next.client)
    expect(all).toHaveLength(2)
    expect(all.map((r) => r.autoContinue)).toEqual([
      { maxTotalTokens: 100_000, usedTokens: 20_000, status: 'complete' },
      { maxTotalTokens: 100_000, usedTokens: 20_000, status: 'complete' },
    ])
  })

  it('never replays a budgeted pass interrupted by a restart', async () => {
    const { dir, client, running, state, providerId } = await ready()
    script(state, [{ cp: checkpoint(1, 10), complete: false }])
    const root = (await start(client, providerId, 100_000)).id as string
    expect(await Effect.runPromise(running.rook.runNext)).toBe(true)
    const [, child] = await reviews(client)
    await Effect.runPromise(running.store.claim) // the second pass starts, then the process dies
    const next = await restart(dir, running, state)
    await drain(next.running)
    expect(state.reviews).toHaveLength(1)
    const failed = await get(next.client, child.id)
    expect(failed.phase).toBe('failed')
    expect(failed.error).toContain('token spend is unknown')
    expect(failed.autoContinue).toEqual({
      maxTotalTokens: 100_000,
      usedTokens: null,
      status: 'unknown',
    })
    const first = await get(next.client, root)
    expect(first.autoContinue).toEqual(failed.autoContinue)
    // The operator may still continue explicitly; that pass does not cascade.
    expect(first.series.canContinue).toBe(true)
    // Unbudgeted interrupted work keeps the ordinary requeue behavior.
    script(state, [{ cp: checkpoint(3, 30, false), complete: true }])
    const plain = (await start(next.client, providerId)).id as string
    await Effect.runPromise(next.running.store.claim)
    const third = await restart(dir, next.running, state)
    expect((await get(third.client, plain)).phase).toBe('queued')
  })

  it('a stale cancel on an earlier pass cancels the queued automatic pass', async () => {
    const { client, running, state, providerId } = await ready()
    script(state, [{ cp: checkpoint(1, 10), complete: false }])
    const root = (await start(client, providerId, 100_000)).id as string
    expect(await Effect.runPromise(running.rook.runNext)).toBe(true)
    const [, queued] = await reviews(client)
    const cancelled = await client.post(`/api/reviews/${root}/cancel`)
    expect(cancelled.status).toBe(200)
    expect(cancelled.json.phase).toBe('incomplete')
    expect(cancelled.json.autoContinue).toEqual({
      maxTotalTokens: 100_000,
      usedTokens: 10_000,
      status: 'stopped',
    })
    expect((await get(client, queued.id)).phase).toBe('cancelled')
    await drain(running)
    expect(state.reviews).toHaveLength(1)
    // An explicit continuation afterwards is the operator's own and is not touched by later cancels.
    script(state, [{ cp: checkpoint(2, 20), complete: false }])
    const manual = (await client.post(`/api/reviews/${root}/continue`)).json.id as string
    expect((await client.post(`/api/reviews/${root}/cancel`)).json.phase).toBe('incomplete')
    expect((await get(client, manual)).phase).toBe('queued')
  })

  it('a stale cancel on an earlier pass stops the running automatic pass and queues nothing', async () => {
    const { client, running, state, providerId } = await ready()
    let call = 0
    state.reviewImpl = async (_input, signal, options) => {
      if (call++ === 0) {
        options.onCheckpoint?.(checkpoint(1, 10))
        return withUsage(false, 10_000)
      }
      // The second pass runs until it is stopped and never reports its spend.
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Interrupted')), { once: true })
      })
    }
    const root = (await start(client, providerId, 100_000)).id as string
    expect(await Effect.runPromise(running.rook.runNext)).toBe(true)
    const [, child] = await reviews(client)
    const work = Effect.runPromise(running.rook.runNext)
    await waitFor(async () => (await get(client, child.id)).phase !== 'queued')
    expect((await client.post(`/api/reviews/${root}/cancel`)).status).toBe(200)
    await work
    const after = await get(client, child.id)
    expect(after.phase).toBe('cancelled')
    expect(after.autoContinue).toEqual({
      maxTotalTokens: 100_000,
      usedTokens: null,
      status: 'stopped',
    })
    expect((await get(client, root)).autoContinue).toEqual(after.autoContinue)
    await drain(running)
    expect(await reviews(client)).toHaveLength(2)
  })

  it('commits a pass and its automatic successor atomically, once, unless a cancel landed first', async () => {
    const { client, running, providerId } = await ready()
    const auto = { maxTotalTokens: 100_000, usedTokens: 10_000, status: 'active' as const }
    const pass = (id: string, childId: string) =>
      Effect.runPromise(
        running.store.continueAutomatically(
          id,
          {
            result: withUsage(false, 10_000),
            series: {
              pass: 1,
              priorFindings: 0,
              completedFiles: 1,
              totalFiles: 3,
              reviewedLines: 10,
            },
            continuation: {
              checkpoint: checkpoint(1, 10),
              model: 'synthetic',
              origin: 'http://127.0.0.1:9',
              pathFilters: [],
            },
          },
          auto,
          childId,
        ),
      )
    const a = (await start(client, providerId, 100_000)).id as string
    await Effect.runPromise(running.store.claim)
    expect(await pass(a, 'child-a')).toBe('child-a')
    // A duplicate commit resolves to the same successor and keeps the chain active.
    expect(await pass(a, 'child-a2')).toBe('child-a')
    expect((await get(client, a)).autoContinue).toEqual(auto)
    expect((await get(client, 'child-a')).autoContinue).toEqual(auto)
    expect((await get(client, 'child-a2')).id).toBeUndefined()
    await Effect.runPromise(running.store.requestCancel('child-a'))

    const b = (await start(client, providerId, 100_000)).id as string
    await Effect.runPromise(running.store.claim)
    expect((await Effect.runPromise(running.store.requestCancel(b))).outcome).toBe('requested')
    expect(await pass(b, 'child-b')).toBeUndefined()
    const stopped = await get(client, b)
    expect(stopped.phase).toBe('incomplete')
    expect(stopped.autoContinue).toEqual({ ...auto, status: 'stopped' })
    expect((await get(client, 'child-b')).id).toBeUndefined()
  })

  it('applies publication and scope guards to automatic passes', async () => {
    const { client, running, state, providerId } = await ready()
    expect(
      (await client.patch('/api/repositories/101', { enabled: true, publish: true })).status,
    ).toBe(200)
    script(state, [{ cp: checkpoint(1, 10), complete: false }])
    await start(client, providerId, 100_000)
    expect(await Effect.runPromise(running.rook.runNext)).toBe(true)
    // Filters changed after the first pass: the queued automatic pass refuses to run.
    expect(
      (await client.patch('/api/repositories/101/path-filters', { pathFilters: ['!docs/**'] }))
        .status,
    ).toBe(200)
    await drain(running)
    expect(state.reviews).toHaveLength(1)
    const [one, two] = await reviews(client)
    expect(two.phase).toBe('failed')
    expect(two.error).toContain('path filters changed')
    expect(two.autoContinue).toEqual({
      maxTotalTokens: 100_000,
      usedTokens: 10_000,
      status: 'stopped',
    })
    expect(one.autoContinue).toEqual(two.autoContinue)
    expect(state.published).toHaveLength(0)
  })
})
