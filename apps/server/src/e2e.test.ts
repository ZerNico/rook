/* eslint-disable typescript/no-unsafe-call, typescript/no-unsafe-type-assertion -- assertions over parsed JSON responses */
// End-to-end preview through the real server, worker, SSE feed and the real
// @rook/reviewer against a scripted local OpenAI-compatible endpoint and a
// synthetic Git repository. GitHub is a local double; no network or inference.
import { publication as renderPublication } from '@rook/github'
import { answerFinding, reviewWith, testProvider } from '@rook/reviewer'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cases } from '../../../evals/cases'
import { heuristicModel } from '../../../evals/heuristic-model'
import { bareClone, makeRepo } from '../../../evals/repo'
import { startScriptedProvider } from '../../../evals/scripted-provider'
import type { Engines } from './ports'
import { githubHost } from './hosts'
import { start } from './server'
import {
  Client,
  FAKE_KEY,
  pr,
  readEvents,
  removeDir,
  repo,
  silent,
  tempDir,
  testConfig,
  waitFor,
} from './testing'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

describe('end-to-end preview', () => {
  it.each(['null-lookup/regression', 'null-lookup/clean', 'multi-window'])(
    'reviews %s and renders a preview',
    async (name) => {
      const large = name === 'multi-window'
      const c = cases.find((x) => x.name === (large ? 'null-lookup/regression' : name))!
      // A large new file sorts before the actual regression. The unchanged caller
      // still has to be read from Git and the final comment must keep its anchor.
      const change = large
        ? {
            ...c.change,
            'src/amounts.ts':
              Array.from({ length: 3000 }, (_, i) => `export const amount${i} = ${i}`).join('\n') +
              '\n',
          }
        : c.change
      const fixture = makeRepo({ base: c.base, changes: [change] })
      cleanups.push(fixture.cleanup)
      const provider = await startScriptedProvider(heuristicModel)
      cleanups.push(provider.close)
      const pull = pr(1, 0, {
        baseSha: fixture.commits.base,
        headSha: fixture.commits.head,
        title: c.title,
      })
      let publishCalls = 0

      const engines: Engines = {
        reviewer: { review: reviewWith, answer: answerFinding, testProvider },
        hosts: [
          githubHost({
            connect: async () => ({ slug: 'rook-e2e' }),
            repositories: async () => [repo],
            pulls: async () => [pull],
            pullStatus: async () => ({
              state: 'open',
              headSha: pull.headSha,
              baseSha: pull.baseSha,
            }),
            withSnapshot: async (_config, _repo, _pr, _signal, run) => {
              const bare = bareClone(fixture)
              try {
                return await run(bare.dir)
              } finally {
                bare.cleanup()
              }
            },
            publication: renderPublication,
            publishOnce: async () => {
              publishCalls++
            },
            publish: async () => {
              publishCalls++
            },
            reportProgress: async () => ({ status: 'unsupported' }),
            commands: async () => [],
          }),
        ],
      }

      const dir = tempDir()
      cleanups.push(() => removeDir(dir))
      const running = await start({ config: testConfig(dir), engines, log: silent, poller: false })
      cleanups.push(() => running.stop())
      const client = new Client(running.url)
      const token = readFileSync(join(dir, 'setup-token'), 'utf8').trim()
      expect(
        (
          await client.post('/api/setup', {
            token,
            username: 'operator',
            password: 'correct horse battery',
          })
        ).status,
      ).toBe(200)
      await client.post('/api/github', { appId: '1', privateKey: FAKE_KEY })
      await client.post('/api/github/sync')
      const saved = await client.post('/api/providers', {
        name: 'Scripted',
        baseUrl: provider.baseUrl,
        model: 'scripted',
        apiKey: 'sk-e2e-synthetic-key',
        ...(large ? { contextWindowTokens: 16_384, maxOutputTokens: 2048 } : null),
      })
      const cursor = (await client.get('/api/snapshot')).json.cursor as number

      const events = readEvents(
        `${running.url}/api/events?after=${cursor}`,
        { cookie: client.cookie },
        50,
        15_000,
      )
      const created = await client.post('/api/reviews', {
        repositoryId: repo.id,
        number: 1,
        providerId: saved.json.id,
        headSha: fixture.commits.head,
      })
      expect(created.status).toBe(200)

      await waitFor(async () => {
        const phase = (await client.get(`/api/reviews/${created.json.id}`)).json.phase
        return ['completed', 'incomplete', 'failed'].includes(phase)
      }, 15_000)
      const detail = (await client.get(`/api/reviews/${created.json.id}`)).json
      expect(detail.error).toBeUndefined()
      expect(detail.phase).toBe('completed')
      expect(detail.result.complete).toBe(true)
      expect(detail.diff).toContain('src/users.ts')
      const stages = detail.result.diagnostics.stages
      expect(stages.investigation.requests).toBeGreaterThan(0)
      if (c.expected.length) {
        expect(stages.verification.requests).toBeGreaterThan(0)
      }
      for (const key of ['requests', 'toolCalls', 'inputTokens', 'outputTokens'] as const) {
        const total = stages.investigation[key] + stages.synthesis[key] + stages.verification[key]
        expect(total).toBe(key === 'requests' ? provider.requests.length : detail.result.usage[key])
      }
      if (large) {
        const coverage = detail.result.coverage
        expect(coverage.contextWindowTokens).toBe(16_384)
        expect(coverage.groupsCompleted).toBeGreaterThan(1)
        expect(coverage.groupsCompleted).toBe(coverage.groupsPlanned)
        expect(coverage.reviewedLines).toBe(coverage.changedLines)
        expect(coverage.reviewedLines).toBeGreaterThan(3000)
        expect(detail.diff).toContain('amount2999')
        expect(detail.activity).toContainEqual(
          expect.objectContaining({ phase: 'investigating', total: coverage.groupsPlanned }),
        )
      }
      const anchors = detail.result.findings.map((f: { path: string; line: number }) => ({
        path: f.path,
        line: f.line,
      }))
      expect(anchors).toEqual(c.expected)

      const publication = (await client.get(`/api/reviews/${created.json.id}/publication`)).json
      expect(typeof publication.body).toBe('string')
      // A file name in the summary isn't enough: the actual reviewer must emit
      // unified diff hunks the GitHub adapter can use for RIGHT-side anchors.
      expect(publication.comments).toHaveLength(c.expected.length)
      for (const expected of c.expected) {
        expect(publication.comments).toContainEqual(expect.objectContaining(expected))
      }
      expect(publishCalls).toBe(0)

      // The provider saw the key; the browser-facing API never did.
      expect(
        provider.headers.some((h) => String(h.authorization).includes('sk-e2e-synthetic-key')),
      ).toBe(true)
      expect(JSON.stringify(detail)).not.toContain('sk-e2e-synthetic-key')

      await running.stop()
      const feed = await events
      const ids = feed.events.map((e) => e.id!)
      expect(
        feed.events.some((e) => e.data.type === 'review' && e.data.id === created.json.id),
      ).toBe(true)
      expect([...ids].sort((a, b) => a - b)).toEqual(ids)
      expect(new Set(ids).size).toBe(ids.length)
    },
    30_000,
  )
})
