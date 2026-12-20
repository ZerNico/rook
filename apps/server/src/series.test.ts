import { reporting } from '../../../evals/scripted-provider'
/* eslint-disable typescript/no-unsafe-call, typescript/no-unsafe-type-assertion, typescript/no-unsafe-return -- assertions over parsed JSON responses */
// Multi-pass reviews and repository path filters. Synthetic repositories and a stub reviewer only.
import { publication } from '@rook/github'
import { Effect } from 'effect'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { ReviewCheckpoint } from '@rook/reviewer'
import { reviewWith, runEffect } from '@rook/reviewer'
import { git, makeRepo } from '../../../evals/repo'
import { startScriptedProvider } from '../../../evals/scripted-provider'
import { learnings as learningsTable } from './db/schema'
import { DB_FILE } from './server'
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

/** Stop the instance and start a new one over the same data directory. */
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

const SECRET_KEY = 'checkpoint-key-that-must-stay-on-the-server'
const checkpoint = (completed: number, lines: number, canContinue = true): ReviewCheckpoint => ({
  version: 1,
  key: SECRET_KEY,
  files: completed ? [[0, -completed]] : [],
  completedFiles: completed,
  totalFiles: 3,
  reviewedLines: lines,
  canContinue,
})

/** Reviewer stub: each call takes the next scripted outcome and reports its checkpoint. */
const script = (state: FakeState, passes: Array<{ cp: ReviewCheckpoint; complete: boolean }>) => {
  let call = 0
  state.reviewImpl = async (_input, _signal, options) => {
    const pass = passes[call++]
    if (!pass) {
      throw new Error('unexpected review call')
    }
    options.onCheckpoint?.(pass.cp)
    return result(pass.complete)
  }
}

const start = async (client: Client, providerId: string) => {
  const created = await client.post('/api/reviews', {
    repositoryId: '101',
    number: 5,
    providerId,
    headSha: sha(2),
  })
  expect(created.status).toBe(200)
  return created.json.id as string
}

const get = async (client: Client, id: string) => (await client.get(`/api/reviews/${id}`)).json

const setFilters = (client: Client, pathFilters: Array<string>) =>
  client.patch('/api/repositories/101/path-filters', { pathFilters })

/** A fresh instance with one review that stopped after the first pass and can continue. */
const incomplete = async () => {
  const ctx = await ready()
  script(ctx.state, [{ cp: checkpoint(1, 10), complete: false }])
  const first = await start(ctx.client, ctx.providerId)
  await drain(ctx.running)
  expect((await get(ctx.client, first)).series.canContinue).toBe(true)
  return { ...ctx, first }
}

/** Two consistent passes over a two-file change: the first stops after one file. */
const twoPasses = (state: FakeState) => {
  let pass = 0
  state.reviewImpl = async (input, _signal, options) => {
    pass++
    const n = ((pass - 1) % 2) + 1
    const path = `src/file-${n}.ts`
    input.onContext?.({
      diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+change${n}\n`,
      policy: [],
    })
    options.onCheckpoint?.({ ...checkpoint(n, n, n === 1), totalFiles: 2 })
    const base = result(n === 2)
    return {
      ...base,
      summary: n === 1 ? 'Introduces lookup.' : 'Adds a consumer.',
      findings: [{ ...base.findings[0], path, line: 1, title: `Issue ${n}` }],
      walkthrough: [{ path, description: `change${n}` }],
      coverage: {
        filesPlanned: 1,
        filesCompleted: 1,
        changedLines: 1,
        reviewedLines: 1,
        groupsPlanned: 1,
        groupsCompleted: 1,
        contextRetries: 0,
        contextWindowTokens: 32_768,
      },
    }
  }
}

describe('multi-pass reviews', () => {
  it('reuses scoped memory across SQLite restart without exposing it through the API', async () => {
    const { dir, running, client, state } = await ready()
    const fixture = makeRepo({
      base: { 'README.md': 'start\n' },
      changes: [
        { 'a.ts': 'export const value = 1\n', 'badge.ts': 'export const independent = true\n' },
        { 'a.ts': 'export const value = 2\n' },
      ],
    })
    const provider = await startScriptedProvider((req) =>
      reporting(req)
        ? { review: { summary: 'Reviewed', walkthrough: [], candidates: [] } }
        : { content: 'done' },
    )
    cleanups.push(fixture.cleanup, provider.close)
    state.reviewImpl = (input, signal, options) =>
      runEffect(
        reviewWith(
          { ...input, cwd: fixture.dir, model: { baseUrl: provider.baseUrl, model: 'synthetic' } },
          options,
        ),
        signal,
      )
    const pull = (head: string) => pr(5, 2, { baseSha: fixture.commits.base, headSha: head })
    state.pulls = [pull(git(fixture.dir, 'rev-parse', 'feature~1'))]
    await client.patch('/api/repositories/101', { enabled: true, publish: false })
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)
    const first = (await client.get('/api/snapshot')).json.reviews[0]
    expect(first.phase).toBe('completed')
    expect(first).not.toHaveProperty('memory')
    const before = provider.requests.length
    const again = await restart(dir, running, state)
    state.pulls = [pull(fixture.commits.head)]
    await Effect.runPromise(again.running.rook.pollOnce)
    await drain(again.running)
    const updated = (await again.client.get('/api/snapshot')).json.reviews[0]
    expect(updated).not.toHaveProperty('memory')
    const detail = await get(again.client, updated.id as string)
    expect(detail).not.toHaveProperty('memory')
    expect(detail.result.followUp).toMatchObject({
      previousId: first.id,
      changedFiles: 1,
      reusedFiles: 1,
    })
    expect(detail.result.changeMap.files).toBe(2)
    expect(detail.diff).toContain('independent = true')
    expect(JSON.stringify(provider.requests.slice(before))).not.toContain('independent = true')
    expect(state.published).toHaveLength(0)
  })

  it.each([false, true])(
    'resumes real checkpoints after SQLite restart (cross-pass import: %s)',
    async (linked) => {
      const { dir, running, client, state, providerId } = await ready()
      const fixture = makeRepo({
        base: { 'README.md': 'start\n' },
        changes: [
          {
            'a.ts': linked
              ? "import { secondFile } from './b'; export const firstFile=secondFile()\n"
              : 'const firstFile=1\n',
            'b.ts': 'export const secondFile=()=>2\n',
            'c.ts': 'const noRead=3\n',
          },
        ],
      })
      const provider = await startScriptedProvider((req) =>
        reporting(req)
          ? {
              review: {
                summary: 'Checked',
                walkthrough: [],
                candidates: [],
                files: [{ id: 1, status: 'checked' }],
              },
            }
          : { content: 'done' },
      )
      cleanups.push(fixture.cleanup, provider.close)
      state.reviewImpl = (input, signal, options) =>
        runEffect(
          reviewWith(
            {
              ...input,
              cwd: fixture.dir,
              base: 'main',
              head: 'feature',
              model: { model: 'synthetic', baseUrl: provider.baseUrl },
            },
            options,
          ),
          signal,
        )
      expect((await client.patch('/api/settings', { maxFiles: 1 })).status).toBe(200)
      expect((await setFilters(client, ['!c.ts'])).status).toBe(200)
      const id = await start(client, providerId)
      await drain(running)
      const one = await get(client, id)
      expect(one.series).toMatchObject({
        pass: 1,
        canContinue: true,
        totalFiles: 2,
        completedFiles: 1,
        reviewedLines: 1,
      })
      expect(one.diff).toContain('firstFile')
      const previousRequests = provider.requests.length
      const again = await restart(dir, running, state)
      const child = await again.client.post(`/api/reviews/${id}/continue`)
      expect(child.status).toBe(200)
      await drain(again.running)
      const two = await get(again.client, child.json.id as string)
      expect(two).toMatchObject({
        phase: 'completed',
        preview: true,
        series: {
          pass: 2,
          previousId: id,
          completedFiles: 2,
          totalFiles: 2,
          reviewedLines: 2,
          canContinue: false,
        },
      })
      expect(two.diff).toContain('secondFile')
      const later = provider.requests.slice(previousRequests)
      const check = later.filter((req) => JSON.stringify(req).includes('## Cross-part check'))
      const investigation = later.filter((req) => !check.includes(req))
      expect(JSON.stringify(investigation)).not.toContain('firstFile')
      if (linked) {
        expect(JSON.stringify(check)).toContain('firstFile')
        expect(JSON.stringify(check)).toContain('secondFile')
      } else {
        expect(check).toHaveLength(0)
      }
      expect(two.diff).not.toContain('firstFile')
      expect(one.series).not.toHaveProperty('links')
      expect(one.series).not.toHaveProperty('reported')
      expect(JSON.stringify(provider.requests)).not.toContain('noRead')
      expect(state.published).toHaveLength(0)
    },
  )

  it('resumes pending verification after restart with no second investigation and publishes from the original patch', async () => {
    const { dir, running, client, state, providerId } = await ready()
    const fixture = makeRepo({
      base: { 'README.md': 'start\n' },
      changes: [{ 'user.ts': 'return null\n' }],
    })
    const claim = {
      path: 'user.ts',
      line: 1,
      title: 'User may be null',
      severity: 'major',
      trigger: 'Unknown id',
      consequence: 'The caller crashes',
      explanation: 'Private claim for verification',
      evidence: ['user.ts:1'],
      suggestion: null,
    }
    const provider = await startScriptedProvider((req) =>
      JSON.stringify(req.messages).includes('independent verifier')
        ? {
            content: JSON.stringify({
              verdict: 'confirmed',
              reason: 'The caller crashes',
              evidence: [],
            }),
          }
        : {
            review: {
              summary: 'Updates users.',
              walkthrough: [],
              candidates: [
                claim,
                { ...claim, title: 'The cache stays empty', trigger: 'Expired user' },
              ],
            },
          },
    )
    cleanups.push(fixture.cleanup, provider.close)
    state.reviewImpl = (input, signal, options) =>
      runEffect(
        reviewWith(
          {
            ...input,
            cwd: fixture.dir,
            base: 'main',
            head: 'feature',
            model: { model: 'synthetic', baseUrl: provider.baseUrl },
          },
          { ...options, budget: { ...options.budget, maxVerifications: options.resume ? 1 : 0 } },
        ),
        signal,
      )
    const parent = await start(client, providerId)
    await drain(running)
    const first = await get(client, parent)
    expect(first.series).toMatchObject({ completedFiles: 1, totalFiles: 1, canContinue: true })
    expect(JSON.stringify(first)).not.toContain('Private claim for verification')
    const again = await restart(dir, running, state)
    const child = await again.client.post(`/api/reviews/${parent}/continue`)
    expect(child.status).toBe(200)
    await drain(again.running)
    const second = await get(again.client, child.json.id)
    expect(second.phase).toBe('incomplete')
    expect(second.result.diagnostics.stages.investigation.requests).toBe(0)
    expect(second.result.findings).toHaveLength(1)
    expect(second.result.summary).toMatch(/^This review is incomplete\./)
    const last = await again.client.post(`/api/reviews/${second.id}/continue`)
    await drain(again.running)
    const third = await get(again.client, last.json.id)
    expect(third.phase).toBe('completed')
    expect(third.result.diagnostics.stages.investigation.requests).toBe(0)
    expect(third.series).toMatchObject({
      pass: 3,
      completedFiles: 1,
      reviewedLines: 1,
      canContinue: false,
    })
    const plan = await again.client.get(`/api/reviews/${third.id}/publication`)
    expect(plan.json).toMatchObject({ passes: 3, confirmation: expect.any(String) })
    const response = await again.client.post(`/api/reviews/${third.id}/publish`, {
      confirmation: plan.json.confirmation,
    })
    expect(response.status).toBe(200)
    expect(state.published[0].result?.summary).toBe('Updates users.')
    expect(state.published[0].result?.findings).toHaveLength(2)
  })

  it('continues step by step with cumulative progress, separate results and no leaked checkpoint', async () => {
    const { client, running, state, providerId } = await ready()
    script(state, [
      { cp: checkpoint(1, 10), complete: false },
      { cp: checkpoint(2, 25), complete: false },
      { cp: checkpoint(3, 31, false), complete: true },
    ])
    const first = await start(client, providerId)
    await drain(running)
    const one = await get(client, first)
    expect(one.phase).toBe('incomplete')
    expect(one.series).toEqual({
      pass: 1,
      priorFindings: 0,
      completedFiles: 1,
      totalFiles: 3,
      reviewedLines: 10,
      canContinue: true,
    })

    const continued = await client.post(`/api/reviews/${first}/continue`)
    expect(continued.status).toBe(200)
    expect(continued.json).toMatchObject({ phase: 'queued', preview: true })
    expect(continued.json.series).toMatchObject({ pass: 2, previousId: first, canContinue: false })
    expect((await get(client, first)).series).toMatchObject({
      nextId: continued.json.id,
      canContinue: false,
    })
    await drain(running)
    const two = await get(client, continued.json.id)
    expect(two.phase).toBe('incomplete')
    expect(two.series).toEqual({
      pass: 2,
      previousId: first,
      priorFindings: 1,
      completedFiles: 2,
      totalFiles: 3,
      reviewedLines: 25,
      canContinue: true,
    })

    const last = await client.post(`/api/reviews/${two.id}/continue`)
    await drain(running)
    const three = await get(client, last.json.id)
    expect(three.phase).toBe('completed')
    expect(three.series).toEqual({
      pass: 3,
      previousId: two.id,
      priorFindings: 2,
      completedFiles: 3,
      totalFiles: 3,
      reviewedLines: 31,
      canContinue: false,
    })
    // Each pass keeps its own result, and the history is linked both ways.
    expect(one.result.findings).toHaveLength(1)
    expect((await get(client, two.id)).series.nextId).toBe(three.id)

    // The second and third passes resume from exactly what the first and second stored.
    expect(state.options.map((o) => o.resume?.completedFiles)).toEqual([undefined, 1, 2])
    expect(state.options.map((o) => o.pathFilters)).toEqual([[], [], []])
    expect(state.options.every((o) => typeof o.onCheckpoint === 'function')).toBe(true)
    // A fresh per-pass budget every time.
    expect(new Set(state.budgets.map((b) => JSON.stringify(b))).size).toBe(1)
    expect(state.published).toHaveLength(0)

    // Neither HTTP responses nor the event stream ever carry the checkpoint.
    const bodies = JSON.stringify([
      one,
      two,
      three,
      (await client.get('/api/snapshot')).json,
      (await client.get(`/api/reviews/${three.id}/publication`)).json,
    ])
    expect(bodies).not.toContain(SECRET_KEY)
    expect(bodies).not.toContain('"checkpoint"')
    expect(bodies).not.toContain('continuation')
    expect(bodies).not.toContain('files')
  })

  it('publishes a finished continuation of an automatic review that was allowed to post', async () => {
    const { client, running, state } = await ready()
    await client.patch('/api/repositories/101', { enabled: true, publish: true })
    twoPasses(state)
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)
    const [parent] = (await client.get('/api/snapshot')).json.reviews
    expect(parent).toMatchObject({ phase: 'incomplete', preview: false })
    expect(state.published).toHaveLength(0)

    const child = await client.post(`/api/reviews/${parent.id}/continue`)
    expect(child.json.preview).toBe(true)
    // A later poll of the same head must not supersede or cancel the continuation.
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)
    const done = await get(client, child.json.id)
    expect(done).toMatchObject({ phase: 'completed', preview: false })
    expect(done.activity.at(-1).message).toBe('Published')
    // One publication of the whole series, through the one-time publisher.
    expect(state.published).toHaveLength(1)
    expect(state.published[0].result?.findings).toHaveLength(2)
    expect(state.published[0].diff).toContain('change1')
    await drain(running)
    expect(state.published).toHaveLength(1)
  })

  it('posts the finished series once over an automatic review that was posted with a gap', async () => {
    const { dir, client, running, state } = await ready()
    await client.patch('/api/repositories/101', { enabled: true, publish: true })
    twoPasses(state)
    const plain = state.reviewImpl!
    let pass = 0
    // The first pass leaves src/file-2.ts open but found a verified issue, so it is posted with
    // a gap. The continuation then reviews that file and completes the series.
    state.reviewImpl = async (input, signal, options) => {
      const r = await plain(input, signal, options)
      if (++pass !== 1) {
        return r
      }
      options.onCheckpoint?.({ ...checkpoint(1, 1), totalFiles: 2 })
      return {
        ...r,
        skipped: [
          {
            path: 'src/file-2.ts',
            reason: 'not reviewed: more context was needed and the token budget ran out',
            lines: 1,
          },
        ],
        coverage: { ...r.coverage!, filesPlanned: 2, changedLines: 2, groupsPlanned: 2 },
        diagnostics: {
          stages: {
            investigation: { requests: 2, toolCalls: 1, inputTokens: 10, outputTokens: 5 },
            synthesis: { requests: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
            verification: { requests: 1, toolCalls: 0, inputTokens: 5, outputTokens: 2 },
          },
          stops: [{ stage: 'investigation', code: 'needs-context' }],
        },
      }
    }
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)
    const [parent] = (await client.get('/api/snapshot')).json.reviews
    expect(parent).toMatchObject({ phase: 'incomplete', preview: false })
    expect(state.published).toHaveLength(1)
    expect(state.published[0].result?.complete).toBe(false)

    const child = await client.post(`/api/reviews/${parent.id}/continue`)
    expect(child.status).toBe(200)
    await drain(running)
    const done = await get(client, child.json.id)
    expect(done).toMatchObject({ phase: 'completed', preview: false })
    expect(done.activity.at(-1).message).toBe('Published')
    // The complete series replaces the partial post through the same publisher.
    expect(state.published).toHaveLength(2)
    expect(state.published[1].result?.complete).toBe(true)
    expect(state.published[1].result?.findings).toHaveLength(2)
    expect((await client.get(`/api/reviews/${child.json.id}/publication`)).status).toBe(200)

    // Nothing is posted again after a restart.
    const again = await restart(dir, running, state)
    await drain(again.running)
    await Effect.runPromise(again.running.rook.pollOnce)
    await drain(again.running)
    expect(state.published).toHaveLength(2)
  })

  it.each([
    ['private automatic review', { enabled: true, publish: false }, undefined],
    [
      'posting turned off before the series finished',
      { enabled: true, publish: true },
      { enabled: true, publish: false },
    ],
    ['a newer push', { enabled: true, publish: true }, 'push'],
  ] as const)(
    'keeps a finished continuation private after a %s',
    async (_name, initial, change) => {
      const { client, running, state } = await ready()
      await client.patch('/api/repositories/101', initial)
      twoPasses(state)
      await Effect.runPromise(running.rook.pollOnce)
      await drain(running)
      const [parent] = (await client.get('/api/snapshot')).json.reviews
      const child = await client.post(`/api/reviews/${parent.id}/continue`)
      if (change === 'push') {
        state.pulls = [pr(5, 9)]
        await Effect.runPromise(running.rook.pollOnce)
      } else if (change) {
        await client.patch('/api/repositories/101', change)
      }
      await drain(running)
      const done = await get(client, child.json.id)
      expect(done).toMatchObject({ phase: 'completed', preview: true })
      expect(state.published.filter((r) => r.series)).toHaveLength(0)
      const row = new DatabaseSync(join(running.rook.deps.config.dataDir, DB_FILE), {
        readOnly: true,
      })
      expect(row.prepare('select publication from reviews where id = ?').get(done.id)).toEqual({
        publication: 'none',
      })
      row.close()
    },
  )

  it('resolves duplicate and concurrent continue requests to one child, across restarts', async () => {
    const { dir, client, running, state, providerId } = await ready()
    script(state, [
      { cp: checkpoint(1, 10), complete: false },
      { cp: checkpoint(3, 30, false), complete: true },
    ])
    const first = await start(client, providerId)
    await drain(running)

    const answers = await Promise.all(
      Array.from({ length: 5 }, () => client.post(`/api/reviews/${first}/continue`)),
    )
    expect(answers.every((a) => a.status === 200)).toBe(true)
    const ids = new Set(answers.map((a) => a.json.id))
    expect(ids.size).toBe(1)

    // The queued child survives a restart; asking again still yields the same child.
    const next = await restart(dir, running, state)
    const again = await next.client.post(`/api/reviews/${first}/continue`)
    expect(again.json.id).toBe([...ids][0])
    expect((await next.client.get('/api/snapshot')).json.reviews).toHaveLength(2)
    await drain(next.running)
    expect(state.options).toHaveLength(2)
    expect(state.options[1]?.resume?.completedFiles).toBe(1)
    // Once the child has finished successfully the slot stays taken.
    const after = await next.client.post(`/api/reviews/${first}/continue`)
    expect(after.json.id).toBe([...ids][0])
    expect(state.options).toHaveLength(2)
  })

  it('survives a restart while a continuation is running', async () => {
    const { dir, client, running, state, providerId } = await ready()
    script(state, [{ cp: checkpoint(1, 10), complete: false }])
    const first = await start(client, providerId)
    await drain(running)
    const child = (await client.post(`/api/reviews/${first}/continue`)).json.id
    await Effect.runPromise(running.store.claim) // claimed, then the process dies
    const next = await restart(dir, running, state)
    expect((await get(next.client, child)).phase).toBe('queued')
    script(state, [{ cp: checkpoint(3, 30, false), complete: true }])
    await drain(next.running)
    expect(await get(next.client, child)).toMatchObject({
      phase: 'completed',
      series: { pass: 2, previousId: first, completedFiles: 3, canContinue: false },
    })
    expect(state.options.at(-1)?.resume?.completedFiles).toBe(1)
  })

  it.each(['failed', 'cancelled'])(
    'does not strand the operator when the continuation %s',
    async (outcome) => {
      const { client, running, state, providerId } = await ready()
      script(state, [{ cp: checkpoint(1, 10), complete: false }])
      const first = await start(client, providerId)
      await drain(running)
      const child = (await client.post(`/api/reviews/${first}/continue`)).json.id
      if (outcome === 'cancelled') {
        expect((await client.post(`/api/reviews/${child}/cancel`)).json.phase).toBe('cancelled')
      } else {
        state.reviewImpl = () => Promise.reject(new Error('provider unavailable'))
        await drain(running)
        expect((await get(client, child)).phase).toBe('failed')
      }
      const parent = await get(client, first)
      expect(parent.series.canContinue).toBe(true)
      expect(parent.series.nextId).toBeUndefined()
      // The dead child stays discoverable by id and keeps its place in the history.
      expect((await get(client, child)).series).toMatchObject({ pass: 2, previousId: first })

      script(state, [{ cp: checkpoint(3, 30, false), complete: true }])
      const retry = await client.post(`/api/reviews/${first}/continue`)
      expect(retry.status).toBe(200)
      expect(retry.json.id).not.toBe(child)
      await drain(running)
      expect((await get(client, retry.json.id)).phase).toBe('completed')
    },
  )

  it('can retry a stalled child from its last valid checkpoint without claiming progress or losing scope checks', async () => {
    const { client, running, state, first, dir } = await incomplete()
    const child = (await client.post(`/api/reviews/${first}/continue`)).json.id as string
    state.reviewImpl = async (_input, _signal, options) => {
      options.onCheckpoint?.(checkpoint(1, 10, false))
      const stage = { requests: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 }
      return {
        ...result(false),
        findings: [],
        coverage: {
          groupsPlanned: 2,
          groupsCompleted: 0,
          filesPlanned: 2,
          filesCompleted: 0,
          changedLines: 20,
          reviewedLines: 0,
          contextRetries: 0,
          contextWindowTokens: 32_768,
        },
        diagnostics: {
          stages: { investigation: stage, synthesis: stage, verification: stage },
          stops: [{ stage: 'investigation', code: 'tokens' }],
        },
      }
    }
    await drain(running)
    const again = await restart(dir, running, state)
    expect((await get(again.client, child)).series).toMatchObject({
      pass: 2,
      completedFiles: 1,
      reviewedLines: 10,
      canContinue: true,
    })
    await setFilters(again.client, ['!private/**'])
    expect((await again.client.post(`/api/reviews/${child}/continue`)).status).toBe(409)
    await setFilters(again.client, [])
    script(state, [{ cp: checkpoint(3, 30, false), complete: true }])
    const next = await again.client.post(`/api/reviews/${child}/continue`)
    expect(next.status).toBe(200)
    await drain(again.running)
    expect(state.options.at(-1)?.resume).toEqual(checkpoint(1, 10))
    expect((await get(again.client, next.json.id as string)).series).toMatchObject({
      pass: 3,
      completedFiles: 3,
      reviewedLines: 30,
    })
    expect(state.published).toHaveLength(0)
  })

  it('only continues incomplete reviews with a usable stored checkpoint', async () => {
    const { client, running, state, providerId } = await ready()
    expect((await client.post('/api/reviews/missing/continue')).status).toBe(404)

    // Complete review: nothing to continue, and no series is invented.
    script(state, [{ cp: checkpoint(3, 30, false), complete: true }])
    const done = await start(client, providerId)
    await drain(running)
    expect((await get(client, done)).series).toBeUndefined()
    expect((await client.post(`/api/reviews/${done}/continue`)).status).toBe(409)

    // Incomplete but the reviewer says it cannot continue: still no series, no continue.
    script(state, [{ cp: checkpoint(1, 10, false), complete: false }])
    const stuck = await start(client, providerId)
    await drain(running)
    expect(await get(client, stuck)).toMatchObject({ phase: 'incomplete' })
    expect((await get(client, stuck)).series).toBeUndefined()
    expect((await client.post(`/api/reviews/${stuck}/continue`)).status).toBe(409)

    // Incomplete without any checkpoint (reviewer that never reports one).
    state.reviewImpl = () => Promise.resolve(result(false))
    const bare = await start(client, providerId)
    await drain(running)
    expect((await get(client, bare)).series).toBeUndefined()
    expect((await client.post(`/api/reviews/${bare}/continue`)).status).toBe(409)

    // An oversized checkpoint is dropped rather than stored.
    state.reviewImpl = (_input, _signal, options) => {
      options.onCheckpoint?.({
        ...checkpoint(1, 10),
        files: Array.from({ length: 80_000 }, (_, i): [number, number] => [i, 99]),
      })
      return Promise.resolve(result(false))
    }
    const huge = await start(client, providerId)
    await drain(running)
    expect((await client.post(`/api/reviews/${huge}/continue`)).status).toBe(409)

    // A completed pass never leaves a resumable checkpoint behind, even if the stub claims one.
    state.reviewImpl = (_input, _signal, options) => {
      options.onCheckpoint?.(checkpoint(3, 30, true))
      return Promise.resolve(result(true))
    }
    const claimed = await start(client, providerId)
    await drain(running)
    expect((await client.post(`/api/reviews/${claimed}/continue`)).status).toBe(409)
  })

  it('retry still starts over instead of resuming', async () => {
    const { client, running, state, providerId } = await ready()
    script(state, [
      { cp: checkpoint(1, 10), complete: false },
      { cp: checkpoint(3, 30, false), complete: true },
    ])
    const first = await start(client, providerId)
    await drain(running)
    const retried = await client.post(`/api/reviews/${first}/retry`)
    expect(retried.json.series).toBeUndefined()
    await drain(running)
    expect(state.options[1]?.resume).toBeUndefined()
    // The original can still be continued; the retry is an unrelated review.
    expect((await get(client, first)).series.canContinue).toBe(true)
  })

  describe('scope', () => {
    it('continues when the scope is unchanged, including re-saved identical settings', async () => {
      const { client, running, state, providerId, first } = await incomplete()
      expect((await setFilters(client, [])).status).toBe(200)
      expect(
        (
          await client.post('/api/providers', {
            id: providerId,
            name: 'Renamed only',
            baseUrl: 'http://127.0.0.1:9/v1',
            model: 'synthetic',
          })
        ).status,
      ).toBe(200)
      script(state, [{ cp: checkpoint(3, 30, false), complete: true }])
      expect((await client.post(`/api/reviews/${first}/continue`)).status).toBe(200)
      await drain(running)
      expect(state.options).toHaveLength(2)
    })

    it('rejects changed path filters before any code is sent, at request and at start', async () => {
      const { client, running, state, first } = await incomplete()
      expect((await setFilters(client, ['src/**'])).status).toBe(200)
      expect((await client.post(`/api/reviews/${first}/continue`)).status).toBe(409)

      // Back to the original scope, queue a pass, then change the filters before it starts.
      expect((await setFilters(client, [])).status).toBe(200)
      const child = (await client.post(`/api/reviews/${first}/continue`)).json.id
      expect((await setFilters(client, ['docs/**'])).status).toBe(200)
      await drain(running)
      expect(state.options).toHaveLength(1)
      const failed = await get(client, child)
      expect(failed.phase).toBe('failed')
      expect(failed.error).toContain('path filters changed')
      // The slot is free again, but the changed scope still cannot resume the old pass.
      expect((await client.post(`/api/reviews/${first}/continue`)).status).toBe(409)
    })

    it('rejects changed learnings before any code is sent', async () => {
      const { client, running, state, first } = await incomplete()
      const at = new Date().toISOString()
      const learning = {
        id: 'l1',
        repositoryId: '101',
        text: 'Lookups may return null on purpose.',
        state: 'active' as const,
        digest: 'd1',
        authorLogin: 'maintainer',
        sourceNumber: 5,
        createdAt: at,
        updatedAt: at,
      }
      await Effect.runPromise(running.store.db.insert(learningsTable).values(learning))
      const refused = await client.post(`/api/reviews/${first}/continue`)
      expect(refused.status).toBe(409)
      expect(refused.json.error).toContain('learnings changed')
      expect(state.options).toHaveLength(1)
      // Back to the set the first pass used, it continues.
      await client.del('/api/repositories/101/learnings/l1')
      script(state, [{ cp: checkpoint(3, 30, false), complete: true }])
      expect((await client.post(`/api/reviews/${first}/continue`)).status).toBe(200)
      await drain(running)
      expect(state.options).toHaveLength(2)
    })

    it('rejects a changed provider model, origin or removal', async () => {
      const { client, running, providerId, first, state } = await incomplete()
      const save = (extra: { model?: string; baseUrl?: string; apiKey?: string }) =>
        client.post('/api/providers', {
          id: providerId,
          name: 'Local',
          baseUrl: 'http://127.0.0.1:9/v1',
          model: 'synthetic',
          ...extra,
        })
      expect((await save({ model: 'other-model' })).status).toBe(200)
      expect((await client.post(`/api/reviews/${first}/continue`)).status).toBe(409)
      expect((await save({})).status).toBe(200)
      expect(
        (await save({ baseUrl: 'https://other.example.invalid/v1', apiKey: 'sk-other-synthetic' }))
          .status,
      ).toBe(200)
      expect((await client.post(`/api/reviews/${first}/continue`)).status).toBe(409)
      expect((await client.del(`/api/providers/${providerId}`)).status).toBe(200)
      expect((await client.post(`/api/reviews/${first}/continue`)).status).toBe(409)
      await drain(running)
      expect(state.options).toHaveLength(1)
    })

    it('fails a queued pass whose provider changed before it started', async () => {
      const { client, running, providerId, first, state } = await incomplete()
      const child = (await client.post(`/api/reviews/${first}/continue`)).json.id
      await client.post('/api/providers', {
        id: providerId,
        name: 'Local',
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'changed',
      })
      await drain(running)
      expect(state.options).toHaveLength(1)
      expect((await get(client, child)).error).toContain('provider changed')
    })
  })

  describe('legacy data', () => {
    it('keeps pre-series reviews and repositories working without inventing completion', async () => {
      const { dir, client, running, state, providerId } = await ready()
      script(state, [{ cp: checkpoint(3, 30, false), complete: true }])
      const old = await start(client, providerId)
      await drain(running)
      await running.stop()
      // Rewrite as data written before this feature: incomplete, no series columns set.
      const db = new DatabaseSync(join(dir, DB_FILE))
      db.prepare(
        "update reviews set phase = 'incomplete', parent_id = null, series = null, continuation = null where id = ?",
      ).run(old)
      db.close()

      const next = await restart(dir, running, state)
      const legacy = await get(next.client, old)
      expect(legacy.phase).toBe('incomplete')
      expect(legacy.series).toBeUndefined()
      const snapshot = (await next.client.get('/api/snapshot')).json
      expect(snapshot.reviews[0].series).toBeUndefined()
      expect(snapshot.repositories.every((r: any) => r.pathFilters === undefined)).toBe(true)
      expect((await next.client.post(`/api/reviews/${old}/continue`)).status).toBe(409)
      // Retrying starts over as before.
      expect((await next.client.post(`/api/reviews/${old}/retry`)).status).toBe(200)
    })

    it('loads rows saved with the removed automatic continuation and ignores them', async () => {
      const { dir, client, running, state, providerId } = await ready()
      script(state, [
        { cp: checkpoint(1, 10), complete: false },
        { cp: checkpoint(2, 25), complete: false },
        { cp: checkpoint(2, 25), complete: false },
      ])
      const id = await start(client, providerId)
      await drain(running)
      const running2 = await start(client, providerId)
      await running.stop()
      // Data written while budgeted continuation existed: an active chain on a finished pass and
      // a pass the restart interrupted mid-run, which used to fail without a requeue.
      const db = new DatabaseSync(join(dir, DB_FILE))
      const auto = JSON.stringify({ maxTotalTokens: 400_000, usedTokens: 90_000, status: 'active' })
      db.prepare('update reviews set auto_continue = ? where id = ?').run(auto, id)
      db.prepare("update reviews set auto_continue = ?, phase = 'investigating' where id = ?").run(
        auto,
        running2,
      )
      db.close()

      const next = await restart(dir, running, state)
      const old = await get(next.client, id)
      expect(old.phase).toBe('incomplete')
      expect(old).not.toHaveProperty('autoContinue')
      const interrupted = await get(next.client, running2)
      expect(interrupted.phase).toBe('queued')
      expect(interrupted.activity.at(-1).message).toBe('Requeued after restart')
      // A plain continue still works and queues exactly one manual pass, with no allowance.
      const child = await next.client.post(`/api/reviews/${id}/continue`, {
        maxTotalTokens: 30_000,
      })
      expect(child.status).toBe(200)
      expect(child.json).not.toHaveProperty('autoContinue')
      await drain(next.running)
      const after = (await next.client.get('/api/snapshot')).json.reviews
      expect(after.every((r: { autoContinue?: unknown }) => r.autoContinue === undefined)).toBe(
        true,
      )
      // The first pass, the requeued interrupted one and the continuation. Nothing else queued.
      expect(state.reviews).toHaveLength(3)
      // A stale page that still sends an allowance starts one ordinary private review.
      script(state, [{ cp: checkpoint(3, 31, false), complete: true }])
      const fresh = await next.client.post('/api/reviews', {
        repositoryId: '101',
        number: 5,
        providerId,
        headSha: sha(2),
        maxTotalTokens: 400_000,
      })
      expect(fresh.status).toBe(200)
      expect(fresh.json).not.toHaveProperty('autoContinue')
    })

    it('treats a malformed stored continuation as not continuable', async () => {
      const { dir, client, running, state, providerId } = await ready()
      script(state, [{ cp: checkpoint(1, 10), complete: false }])
      const id = await start(client, providerId)
      await drain(running)
      await running.stop()
      const db = new DatabaseSync(join(dir, DB_FILE))
      db.prepare('update reviews set continuation = ? where id = ?').run('{"checkpoint":1}', id)
      db.close()
      const next = await restart(dir, running, state)
      expect((await get(next.client, id)).series.canContinue).toBe(false)
      expect((await next.client.post(`/api/reviews/${id}/continue`)).status).toBe(409)
    })
  })

  it('exposes the series through snapshot invalidation events', async () => {
    const { client, running, state, providerId } = await ready()
    script(state, [{ cp: checkpoint(1, 10), complete: false }])
    const first = await start(client, providerId)
    await drain(running)
    const before = await Effect.runPromise(running.store.cursor)
    const child = (await client.post(`/api/reviews/${first}/continue`)).json.id
    const events = await Effect.runPromise(running.store.eventsAfter(before, 50))
    // Both the new pass and its parent (whose continue/next link changed) are invalidated.
    expect(events.filter((e) => e.kind === 'review').map((e) => e.reviewId)).toEqual(
      expect.arrayContaining([child, first]),
    )
  })
})

describe('repository path filters', () => {
  it('stores validated filters, passes them to every review and survives sync and restart', async () => {
    const { dir, client, running, state, providerId } = await ready()
    const before = (await client.get('/api/snapshot')).json.cursor
    const set = await setFilters(client, ['src/**', '!src/generated/**'])
    expect(set.status).toBe(200)
    expect(set.json).toMatchObject({ id: '101', pathFilters: ['src/**', '!src/generated/**'] })
    const snapshot = (await client.get('/api/snapshot')).json
    expect(snapshot.cursor).toBeGreaterThan(before)
    expect(snapshot.repositories.find((r: any) => r.id === '101').pathFilters).toEqual([
      'src/**',
      '!src/generated/**',
    ])
    expect(snapshot.repositories.find((r: any) => r.id === '102').pathFilters).toBeUndefined()

    // Re-syncing from GitHub keeps them, flags included.
    await client.patch('/api/repositories/101', { enabled: true, publish: false })
    const synced = (await client.post('/api/github/sync')).json
    expect(synced.find((r: any) => r.id === '101').pathFilters).toEqual([
      'src/**',
      '!src/generated/**',
    ])

    await start(client, providerId)
    await drain(running)
    expect(state.options[0]?.pathFilters).toEqual(['src/**', '!src/generated/**'])

    const next = await restart(dir, running, state)
    const after = (await next.client.get('/api/snapshot')).json.repositories
    expect(after.find((r: any) => r.id === '101').pathFilters).toEqual([
      'src/**',
      '!src/generated/**',
    ])
    expect((await setFilters(next.client, [])).json.pathFilters).toBeUndefined()
    await Effect.runPromise(next.running.rook.pollOnce)
    await drain(next.running)
    expect(state.options.at(-1)?.pathFilters).toEqual([])
  })

  it('rejects invalid filters without changing the stored ones', async () => {
    const { client } = await ready()
    expect((await setFilters(client, ['docs/**'])).status).toBe(200)
    for (const bad of [['../secret'], ['/etc/passwd'], ['!!a'], ['a\nb'], ['x'.repeat(300)]]) {
      expect((await setFilters(client, bad)).status).toBe(400)
    }
    expect(
      (
        await setFilters(
          client,
          Array.from({ length: 101 }, (_, i) => `d${i}/**`),
        )
      ).status,
    ).toBe(400)
    expect(
      (await client.patch('/api/repositories/101/path-filters', { pathFilters: 'src' })).status,
    ).toBe(400)
    const repos = (await client.get('/api/snapshot')).json.repositories
    expect(repos.find((r: any) => r.id === '101').pathFilters).toEqual(['docs/**'])
  })

  it('needs a known repository, a session and a same-origin request', async () => {
    const { client, running } = await ready()
    expect(
      (await client.patch('/api/repositories/nope/path-filters', { pathFilters: [] })).status,
    ).toBe(404)
    const anonymous = new Client(running.url)
    expect((await setFilters(anonymous, ['src/**'])).status).toBe(401)
    expect(
      (
        await client.req(
          'PATCH',
          '/api/repositories/101/path-filters',
          { pathFilters: ['src/**'] },
          { origin: 'https://evil.example.invalid' },
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await client.post(
          '/api/reviews/anything/continue',
          {},
          { origin: 'https://evil.example.invalid' },
        )
      ).status,
    ).toBe(403)
    expect((await client.get('/api/snapshot')).json.repositories[0].pathFilters).toBeUndefined()
  })
})

describe('series migration', () => {
  it('adds nullable columns to an existing installation and keeps its rows', async () => {
    const { migrate } = await import('drizzle-orm/effect-sqlite-node/migrator')
    const { SqliteClient } = await import('@effect/sql-sqlite-node')
    const { Layer } = await import('effect')
    const { cpSync } = await import('node:fs')
    const { makeStore, migrationsFolder, openStore } = await import('./db/store')
    const dir = tempDir()
    cleanups.push(() => removeDir(dir))
    const file = join(dir, 'rook.sqlite')
    // The previous release: every migration before the series one.
    const previous = join(dir, 'previous-migrations')
    for (const name of ['20261213014203_init', '20261213095537_model_limits']) {
      cpSync(join(migrationsFolder, name), join(previous, name), { recursive: true })
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(SqliteClient.layer({ filename: file }))
          const store = yield* makeStore.pipe(Effect.provide(context))
          yield* migrate(store.db, { migrationsFolder: previous })
        }),
      ),
    )
    const raw = new DatabaseSync(file)
    raw
      .prepare(
        "insert into repositories (id, full_name, installation_id, enabled, publish, active) values ('1', 'example/widgets', 7, 1, 0, 1)",
      )
      .run()
    const insert = raw.prepare(
      "insert into reviews (id, repository_id, repo, number, pr, head_sha, base_sha, phase, preview, trigger, provider_id, model, result, created_at, updated_at) values (?, '1', 'example/widgets', 5, ?, ?, ?, ?, 1, 'manual', 'p', 'm', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
    )
    const change = pr(5, 2)
    insert.run(
      'old-1',
      JSON.stringify(change),
      sha(2),
      sha(1),
      'incomplete',
      JSON.stringify(result(false)),
    )
    insert.run(
      'old-2',
      JSON.stringify(change),
      sha(2),
      sha(1),
      'completed',
      JSON.stringify(result(true)),
    )
    raw.close()

    const { snapshot, again } = await Effect.runPromise(
      Effect.scoped(
        openStore(file).pipe(
          Effect.flatMap((store) =>
            Effect.all({ snapshot: store.snapshot(10), again: store.reviewDetail('old-1') }),
          ),
        ),
      ),
    )
    expect(snapshot.reviews.map((r) => r.id).toSorted()).toEqual(['old-1', 'old-2'])
    expect(snapshot.reviews.every((r) => r.series === undefined)).toBe(true)
    expect(snapshot.repositories).toEqual([
      { id: '1', fullName: 'example/widgets', installationId: 7, enabled: true, publish: false },
    ])
    expect(again?.series).toBeUndefined()

    // Two live children of one parent are refused by the database itself.
    const db = new DatabaseSync(file)
    const child = db.prepare(
      "insert into reviews (id, repository_id, repo, number, pr, head_sha, base_sha, phase, preview, trigger, provider_id, model, parent_id, created_at, updated_at) values (?, '1', 'example/widgets', 5, ?, ?, ?, ?, 1, 'manual', 'p', 'm', 'old-1', 'x', 'x')",
    )
    child.run('c1', JSON.stringify(change), sha(2), sha(1), 'queued')
    expect(() => child.run('c2', JSON.stringify(change), sha(2), sha(1), 'incomplete')).toThrow(
      /unique/i,
    )
    db.prepare("update reviews set phase = 'failed' where id = 'c1'").run()
    child.run('c2', JSON.stringify(change), sha(2), sha(1), 'queued')
    db.close()
  })
})

const saved = async () => {
  const ctx = await ready()
  const id = await start(ctx.client, ctx.providerId)
  await drain(ctx.running)
  const path = `/api/reviews/${id}`
  const plan = (await ctx.client.get(`${path}/publication`)).json
  expect(plan.confirmation).toMatch(/^[a-f0-9]{64}$/)
  return { ...ctx, id, path, payload: { confirmation: plan.confirmation as string } }
}
const passSummaries = (state: FakeState, summaries: [string, string]) => {
  let pass = 0
  state.reviewImpl = async (input, _signal, options) => {
    pass++
    const path = `src/file-${pass}.ts`
    input.onContext?.({
      diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+change${pass}\n`,
      policy: [],
    })
    options.onCheckpoint?.({ ...checkpoint(pass, pass, pass === 1), totalFiles: 2 })
    const base = result(pass === 2)
    return {
      ...base,
      summary: summaries[pass - 1] ?? '',
      findings: [{ ...base.findings[0], path, line: 1, title: `Issue ${pass}` }],
      walkthrough: [{ path, description: `change${pass}` }],
      coverage: {
        filesPlanned: 1,
        filesCompleted: 1,
        changedLines: 1,
        reviewedLines: 1,
        groupsPlanned: 1,
        groupsCompleted: 1,
        contextRetries: 0,
        contextWindowTokens: 32_768,
      },
    }
  }
}

describe('one-time manual GitHub publication', () => {
  it('binds a disabled summary to the approved plan and keeps the published mode after restart', async () => {
    const { dir, running, client, state, providerId } = await ready()
    running.rook.deps.engines.hosts[0].publication = publication
    const id = await start(client, providerId)
    await drain(running)
    const url = `/api/reviews/${id}`
    const pref = '/api/repositories/101/description-summary'
    const before = (await client.get(`${url}/publication`)).json
    await client.patch(pref, { descriptionSummary: false, summaryDisabled: true })
    const disabled = (await client.get(`${url}/publication`)).json
    expect(disabled.body).not.toContain('Synthetic summary')
    expect(disabled).not.toHaveProperty('description')
    expect(disabled.confirmation).not.toBe(before.confirmation)
    expect(
      (await client.post(`${url}/publish`, { confirmation: before.confirmation })).status,
    ).toBe(409)
    expect(
      (await client.post(`${url}/publish`, { confirmation: disabled.confirmation })).status,
    ).toBe(200)
    const again = await restart(dir, running, state)
    again.running.rook.deps.engines.hosts[0].publication = publication
    await again.client.patch(pref, { descriptionSummary: false })
    expect((await again.client.get(`${url}/publication`)).json.body).toBe(disabled.body)
    expect(state.published).toHaveLength(1)
  })

  it('defaults new repositories to PR descriptions and preserves a comment-only choice across sync and restart', async () => {
    const { dir, running, client, state, providerId } = await ready()
    running.rook.deps.engines.hosts[0].publication = publication
    const id = await start(client, providerId)
    await drain(running)
    const url = `/api/reviews/${id}`
    const pref = '/api/repositories/101/description-summary'
    const before = (await client.get(`${url}/publication`)).json
    expect(before.description).toContain('Synthetic summary')
    expect(before.body).not.toContain('Synthetic summary')
    expect((await new Client(client.base).patch(pref, { descriptionSummary: false })).status).toBe(
      401,
    )
    expect((await client.patch(pref, { descriptionSummary: false, publish: true })).status).toBe(
      400,
    )
    const changed = await client.patch(pref, { descriptionSummary: false })
    expect(changed.json).toMatchObject({ enabled: false, publish: false })
    expect(changed.json).not.toHaveProperty('descriptionSummary')
    await client.post('/api/github/sync')
    const again = await restart(dir, running, state)
    again.running.rook.deps.engines.hosts[0].publication = publication
    const next = (await again.client.get(`${url}/publication`)).json
    expect(next).not.toHaveProperty('description')
    expect(next.body).toContain('Synthetic summary')
    expect(next.confirmation).not.toBe(before.confirmation)
    expect(
      (await again.client.post(`${url}/publish`, { confirmation: before.confirmation })).status,
    ).toBe(409)
    expect(state.published).toHaveLength(0)
    expect(
      (await again.client.post(`${url}/publish`, { confirmation: next.confirmation })).status,
    ).toBe(200)
    expect(state.published).toHaveLength(1)
    expect((await again.client.patch(pref, { descriptionSummary: true })).status).toBe(200)
    const historical = (await again.client.get(`${url}/publication`)).json
    expect(historical).not.toHaveProperty('description')
    expect(historical.body).toBe(next.body)
    expect(state.reviews).toHaveLength(1)
  })

  it('requires authenticated same-origin confirmation of the exact review and never accepts Markdown or a target', async () => {
    const { client, state, path, payload, running, providerId } = await saved()
    const url = `${path}/publish`
    expect((await new Client(client.base).post(url, payload)).status).toBe(401)
    expect((await client.post(url, payload, { origin: 'https://elsewhere.invalid' })).status).toBe(
      403,
    )
    expect((await client.post(url, {})).status).toBe(400)
    expect((await client.post(url, { ...payload, body: 'different' })).status).toBe(400)
    expect((await client.post(url, { ...payload, repositoryId: '102' })).status).toBe(400)
    expect((await client.post(url, { confirmation: '0'.repeat(64) })).status).toBe(409)
    const different = await start(client, providerId)
    await drain(running)
    expect((await client.post(`/api/reviews/${different}/publish`, payload)).status).toBe(409)
    await setFilters(client, ['!src/private/**'])
    expect((await client.post(url, payload)).status).toBe(409)
    expect(state.published).toHaveLength(0)
  })
  it('publishes once under concurrent clicks and restart without changing repository flags or running inference', async () => {
    const { client, state, path, payload, dir, running } = await saved()
    const before = (await client.get('/api/snapshot')).json.repositories
    const attempts = await Promise.all([
      client.post(`${path}/publish`, payload),
      client.post(`${path}/publish`, payload),
    ])
    expect(attempts.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 409])
    expect(state.published).toHaveLength(1)
    expect(state.reviews).toHaveLength(1)
    expect((await client.get(path)).json).toMatchObject({ preview: false, phase: 'completed' })
    expect((await client.get(`${path}/publication`)).json).not.toHaveProperty('confirmation')
    expect((await client.get('/api/snapshot')).json.repositories).toEqual(before)
    const again = await restart(dir, running, state)
    expect((await again.client.post(`${path}/publish`, payload)).status).toBe(409)
    expect(state.published).toHaveLength(1)
  })
  it('withholds confirmation if the result is incomplete or a draft or fork', async () => {
    const { client, state, running, providerId } = await ready()
    for (const flags of [{ draft: true }, { fork: true }, {}]) {
      state.pulls = [pr(5, 2, flags)]
      state.reviewImpl = async () => result(Boolean(flags.draft || flags.fork))
      const id = await start(client, providerId)
      await drain(running)
      expect((await client.get(`/api/reviews/${id}/publication`)).json).not.toHaveProperty(
        'confirmation',
      )
      expect(
        (await client.post(`/api/reviews/${id}/publish`, { confirmation: '1'.repeat(64) })).status,
      ).toBe(409)
    }
    expect(state.published).toHaveLength(0)
  })
  it('keeps a failed preflight private, but does not offer a blind retry after an uncertain write', async () => {
    const { client, running, state, path, payload } = await saved()
    const original = running.rook.deps.engines.hosts[0].publishOnce
    running.rook.deps.engines.hosts[0].publishOnce = async () => {
      throw new Error('The head moved')
    }
    expect((await client.post(`${path}/publish`, payload)).status).toBe(409)
    expect((await client.get(path)).json.preview).toBe(true)
    running.rook.deps.engines.hosts[0].publishOnce = original
    state.publishError = new Error('socket hang up')
    expect((await client.post(`${path}/publish`, payload)).status).toBe(502)
    expect((await client.get(path)).json).toMatchObject({
      phase: 'completed',
      preview: false,
      error: expect.stringMatching(/Check the pull request/),
    })
    state.publishError = undefined
    expect((await client.post(`${path}/publish`, payload)).status).toBe(409)
    expect(state.published).toHaveLength(0)
  })
  it('recovers interrupted explicit publication as ambiguous, never as private or successfully posted', async () => {
    const { client, state, path, payload, id, dir, running } = await saved()
    const selected = await get(client, id)
    expect(
      await Effect.runPromise(running.store.claimPublication(id, selected.updatedAt as string)),
    ).toBe(true)
    const again = await restart(dir, running, state)
    expect((await again.client.get(path)).json).toMatchObject({
      phase: 'completed',
      preview: false,
      error: expect.stringMatching(/interrupted/),
    })
    expect((await again.client.post(`${path}/publish`, payload)).status).toBe(409)
    expect(state.published).toHaveLength(0)
  })
  it('projects both passes into the same plan for preview and publish without rewriting history', async () => {
    const { client, running, providerId, state } = await ready()
    passSummaries(state, [
      'Introduces lookup.\n\nIncomplete review: missing changes.',
      'Adds a consumer.',
    ])
    const root = await start(client, providerId)
    await drain(running)
    const second = await client.post(`/api/reviews/${root}/continue`)
    await drain(running)
    const url = `/api/reviews/${second.json.id}`
    const plan = (await client.get(`${url}/publication`)).json
    expect(plan).toMatchObject({ passes: 2, confirmation: expect.any(String) })
    expect(plan.comments).toHaveLength(2)
    expect(state.published).toHaveLength(0)
    const res = await client.post(`${url}/publish`, { confirmation: plan.confirmation })
    expect(res.status).toBe(200)
    expect(state.published[0].result?.findings).toHaveLength(2)
    expect(state.published[0].result?.summary).not.toContain('Incomplete review')
    expect(state.published[0].diff).toContain('change1')
    expect(state.published[0].diff).toContain('change2')
    expect((await get(client, root)).phase).toBe('incomplete')
    expect(res.json.result.findings).toHaveLength(1)
    expect(res.json.preview).toBe(false)
    expect(state.reviews).toHaveLength(2)
  })

  it('leaves an older follow-up warning out of the completed series', async () => {
    const { client, running, providerId, state } = await ready()
    passSummaries(state, [
      'Updated areas: This review is incomplete. 1 possible issue could not be verified.',
      'Checks callers.',
    ])
    const root = await start(client, providerId)
    await drain(running)
    const second = await client.post(`/api/reviews/${root}/continue`)
    await drain(running)
    const url = `/api/reviews/${second.json.id}`
    const plan = (await client.get(`${url}/publication`)).json
    const res = await client.post(`${url}/publish`, { confirmation: plan.confirmation })
    expect(res.status).toBe(200)
    expect(state.published[0].result?.summary).toBe('Checks callers.')
    expect((await get(client, root)).result.summary).toContain('This review is incomplete.')
  })

  it('merges grouped release notes across passes and drops pass-level notes', async () => {
    const { client, running, providerId, state } = await ready()
    passSummaries(state, [
      '* **Chores**\n  * Updates the lockfile.\n\nThis review is incomplete. 1 of 2 groups could not be reviewed.',
      'Updated areas:\n\n* **New Features**\n  * Adds a consumer.\n\n* **Chores**\n  * updates the lockfile',
    ])
    const root = await start(client, providerId)
    await drain(running)
    const second = await client.post(`/api/reviews/${root}/continue`)
    await drain(running)
    const url = `/api/reviews/${second.json.id}`
    const plan = (await client.get(`${url}/publication`)).json
    const res = await client.post(`${url}/publish`, { confirmation: plan.confirmation })
    expect(res.status).toBe(200)
    const summary =
      '* **New Features**\n  * Adds a consumer.\n\n* **Chores**\n  * Updates the lockfile.'
    expect(state.published[0].result?.summary).toBe(summary)
  })
})
