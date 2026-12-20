import { reporting } from '../../../evals/scripted-provider'
/* eslint-disable typescript/no-unsafe-call, typescript/no-unsafe-type-assertion -- assertions over parsed JSON responses and SQLite rows */
// Automatic reviews posted with a gap. A synthetic Git repository, a scripted model and the real
// reviewer; the code host is the stub from testing.ts. No network, inference or GitHub writes.
import { publication } from '@rook/github'
import { reviewWith, runEffect } from '@rook/reviewer'
import { Effect } from 'effect'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { git, makeRepo } from '../../../evals/repo'
import { startScriptedProvider, textOf } from '../../../evals/scripted-provider'
import type { ChatRequest, ScriptReply } from '../../../evals/scripted-provider'
import { progressOutcome } from './host-progress'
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

const PASSWORD = 'correct horse battery'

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

const STUCK = 'src/stuck/loop.ts'

/** Enough changed lines for planned assessments, plus one file no amount of reading settles. */
const change = (edit: number) => ({
  ...Object.fromEntries(
    Array.from({ length: 160 }, (_, i) => [
      `src/area${i % 8}/service_${String(i).padStart(3, '0')}.ts`,
      Array.from(
        { length: 97 },
        (_, j) => `export const s${j} = { key: 'id_${i}_${j}', rev: ${i === 7 ? edit : 0} }`,
      ).join('\n') + '\n',
    ]),
  ),
  [STUCK]: Array.from({ length: 40 }, (_, j) => `export const loop${j} = ${j}`).join('\n') + '\n',
})

const firstUser = (req: ChatRequest) =>
  textOf(req.messages.find((m) => m.role === 'user') ?? { role: 'user' })
const entriesOf = (req: ChatRequest) =>
  [...firstUser(req).matchAll(/^### File (\d+): (?:\S+ -> )?(\S+) \(/gm)].map(
    ([, id, path]) => [Number(id), path ?? ''] as const,
  )
const rounds = (req: ChatRequest) =>
  req.messages.filter((m) => m.role === 'assistant' && m.tool_calls?.length).length

/** Every entry is checked after one read, except STUCK, which keeps asking for new lines. */
const stubborn = (req: ChatRequest): ScriptReply => {
  const entries = entriesOf(req)
  const stuck = entries.find(([, path]) => path === STUCK)
  if (!reporting(req)) {
    const n = rounds(req)
    if (stuck) {
      return {
        toolCalls: [
          { name: 'readFile', arguments: { path: STUCK, startLine: n + 1, endLine: n + 1 } },
        ],
      }
    }
    return n === 0 && entries[0]
      ? { toolCalls: [{ name: 'readFile', arguments: { path: entries[0][1], endLine: 3 } }] }
      : { content: 'done' }
  }
  return {
    review: {
      summary: 'Checked.',
      walkthrough: [],
      candidates: [],
      files: entries.map(([id]) =>
        id === stuck?.[0]
          ? { id, status: 'open', need: { kind: 'question', target: 'What calls it?' } }
          : { id, status: 'checked', need: null },
      ),
    },
  }
}

describe('automatic reviews posted with a gap', () => {
  it('names the file it could not settle, posts once, survives a restart and reviews it again on the next push', async () => {
    const { dir, running, client, state } = await ready()
    const fixture = makeRepo({ base: { 'README.md': 'start\n' }, changes: [change(1), change(2)] })
    const provider = await startScriptedProvider(stubborn)
    cleanups.push(fixture.cleanup, provider.close)
    state.reviewImpl = (input, signal, options) =>
      runEffect(
        reviewWith(
          {
            ...input,
            cwd: fixture.dir,
            model: {
              baseUrl: provider.baseUrl,
              model: 'synthetic',
              contextWindowTokens: 1_000_000,
            },
          },
          options,
        ),
        signal,
      )
    const pull = (head: string) => pr(5, 2, { baseSha: fixture.commits.base, headSha: head })
    state.pulls = [pull(git(fixture.dir, 'rev-parse', 'feature~1'))]
    expect(
      (await client.patch('/api/repositories/101', { enabled: true, publish: true })).status,
    ).toBe(200)
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)

    // Bounded: it stopped, said why, and was posted exactly once.
    const [first] = (await client.get('/api/snapshot')).json.reviews
    const detail = (await client.get(`/api/reviews/${first.id}`)).json
    expect(detail.phase).toBe('incomplete')
    expect(detail.result.complete).toBe(false)
    expect(detail.result.skipped).toEqual([
      {
        path: STUCK,
        reason: expect.stringMatching(/^not reviewed: more context was needed and /),
        lines: 40,
      },
    ])
    expect(detail.result.coverage.reviewedLines).toBe(160 * 97)
    expect(provider.requests.length).toBeLessThan(200)
    expect(state.published).toHaveLength(1)
    const [sent] = state.published
    expect(sent).toBeDefined()
    const posted = sent ? publication(sent).body : ''
    expect(posted).toContain('**Partial review.**')
    expect(posted).toContain(`\`${STUCK}\` · 40 changed lines not reviewed.`)
    expect(detail.activity.at(-1).message).toMatch(
      /^Published with a note on what Rook did not review/,
    )
    // The workspace preview comes from the same host renderer as the post (the GitHub package
    // tests that they match). It offers no manual publish for an unfinished review.
    const preview = (await client.get(`/api/reviews/${first.id}/publication`)).json
    expect(preview.body).toBe(`Summary for ${detail.repo}#5`)
    expect(preview).not.toHaveProperty('confirmation')

    // Neutral on the host, and not a baseline.
    const db = new DatabaseSync(join(dir, DB_FILE), { readOnly: true })
    const row = db
      .prepare('select phase, publication, result, memory from reviews where id = ?')
      .get(first.id) as {
      phase: string
      publication: string
      result: string
      memory: string | null
    }
    db.close()
    expect(row).toMatchObject({ phase: 'incomplete', publication: 'published', memory: null })
    expect(
      progressOutcome({
        phase: 'incomplete',
        publication: 'published',
        result: JSON.parse(row.result),
      }),
    ).toBe('incomplete')

    // A restart does not post it again.
    const again = await restart(dir, running, state)
    await drain(again.running)
    expect(state.published).toHaveLength(1)

    // The next push reviews the whole change again, including the file left open.
    const before = provider.requests.length
    state.pulls = [pull(git(fixture.dir, 'rev-parse', 'feature'))]
    await Effect.runPromise(again.running.rook.pollOnce)
    await drain(again.running)
    expect(state.reviews.at(-1)?.baseline).toBeUndefined()
    const later = provider.requests.slice(before)
    expect(later.some((r) => entriesOf(r).some(([, path]) => path === STUCK))).toBe(true)
    const second = (await again.client.get('/api/snapshot')).json.reviews[0]
    expect(second.id).not.toBe(first.id)
    const secondDetail = (await again.client.get(`/api/reviews/${second.id}`)).json
    expect(secondDetail.result).not.toHaveProperty('followUp')
    expect(state.published).toHaveLength(2)
  }, 120_000)

  it('keeps a manual review with the same gap private, with no publish offer', async () => {
    const { running, client, state, providerId } = await ready()
    state.reviewImpl = async () => ({
      ...result(false),
      skipped: [{ path: 'src/a.ts', reason: 'not reviewed: x', lines: 1 }],
      coverage: {
        groupsPlanned: 1,
        groupsCompleted: 0,
        filesPlanned: 2,
        filesCompleted: 1,
        changedLines: 10,
        reviewedLines: 9,
        contextRetries: 0,
        contextWindowTokens: 32_768,
      },
      diagnostics: {
        stages: {
          investigation: { requests: 1, toolCalls: 0, inputTokens: 1, outputTokens: 1 },
          synthesis: { requests: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
          verification: { requests: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
        },
        stops: [{ stage: 'investigation', code: 'needs-context' }],
      },
    })
    const created = await client.post('/api/reviews', {
      repositoryId: '101',
      number: 5,
      providerId,
      headSha: sha(2),
    })
    expect(created.status).toBe(200)
    await drain(running)
    const detail = (await client.get(`/api/reviews/${created.json.id}`)).json
    expect(detail.phase).toBe('incomplete')
    expect(state.published).toHaveLength(0)
    const preview = (await client.get(`/api/reviews/${created.json.id}/publication`)).json
    expect(preview).not.toHaveProperty('confirmation')
  })

  it('does not post an automatic review below the threshold without a verified finding', async () => {
    const { running, client, state } = await ready()
    state.reviewImpl = async () => ({
      ...result(false),
      findings: [],
      skipped: [{ path: 'src/a.ts', reason: 'not reviewed: x', lines: 5 }],
      coverage: {
        groupsPlanned: 2,
        groupsCompleted: 1,
        filesPlanned: 2,
        filesCompleted: 1,
        changedLines: 10,
        reviewedLines: 5,
        contextRetries: 0,
        contextWindowTokens: 32_768,
      },
      diagnostics: {
        stages: {
          investigation: { requests: 1, toolCalls: 0, inputTokens: 1, outputTokens: 1 },
          synthesis: { requests: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
          verification: { requests: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
        },
        stops: [{ stage: 'investigation', code: 'needs-context' }],
      },
    })
    expect(
      (await client.patch('/api/repositories/101', { enabled: true, publish: true })).status,
    ).toBe(200)
    await Effect.runPromise(running.rook.pollOnce)
    await drain(running)
    const [review] = (await client.get('/api/snapshot')).json.reviews
    expect(review.phase).toBe('incomplete')
    expect(state.published).toHaveLength(0)
  })
})
