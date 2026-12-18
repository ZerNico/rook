// Synthetic test doubles and helpers. No network, credentials or inference.
/* eslint-disable typescript/no-explicit-any, typescript/no-unsafe-assignment -- the test client exposes parsed JSON responses for assertions */
import type {
  CommandKind,
  HostWrite,
  ThreadHistory,
  ThreadReply,
  PublishReceipt,
  ThreadGuard,
  WriteDelivery,
  WriteReceipt,
  Progress,
  OpenPullRequest,
  PullRequest,
  Repository,
  Review,
  ReviewLimits,
  ReviewResult,
} from '@rook/core'
import { Effect } from 'effect'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from './config'
import type { ServerConfig } from './config'
import type { Fetcher } from './model-metadata'
import { githubHost } from './hosts'
import { verifyWebhook } from '@rook/github'
import type { AppConfig } from '@rook/github'
import type {
  AnswerInput,
  AnswerResult,
  Engines,
  ModelConfig,
  ReviewInput,
  ReviewOptions,
} from './ports'
import { start } from './server'
import type { Running, StartOptions } from './server'

export const FAKE_KEY = `-----BEGIN RSA PRIVATE KEY-----\nTESTONLYNOTAREALKEY${'A'.repeat(40)}\n-----END RSA PRIVATE KEY-----`
export const sha = (n: number) => n.toString(16).padStart(40, '0')

export const repo: Repository = {
  id: '101',
  fullName: 'example/widgets',
  installationId: 7,
  enabled: false,
  publish: false,
}

export const pr = (
  number: number,
  head: number,
  extra: Partial<PullRequest> = {},
): PullRequest => ({
  number,
  // Most tests exercise a newly opened PR after the repository is enabled.
  defaultBranch: 'main',
  createdAt: '2099-01-01T00:00:00.000Z',
  title: `Change ${number}`,
  author: 'contributor',
  draft: false,
  base: 'main',
  head: `feature-${number}`,
  headSha: sha(head),
  baseSha: sha(1),
  fork: false,
  url: `https://github.example.invalid/example/widgets/pull/${number}`,
  ...extra,
})

export const result = (complete = true): ReviewResult => ({
  summary: 'Synthetic summary',
  walkthrough: [{ path: 'src/a.ts', description: 'Changes lookup' }],
  findings: [
    {
      path: 'src/a.ts',
      line: 3,
      title: 'Null dereference',
      severity: 'major',
      explanation: 'Lookup can return null.',
      failureScenario: 'Missing key crashes caller.',
      evidence: ['src/b.ts:10'],
    },
  ],
  rejected: [],
  skipped: [],
  complete,
  usage: { inputTokens: 10, outputTokens: 5, toolCalls: 2 },
})

export interface FakeState {
  reviewConfig?: (baseSha: string) => Promise<string | undefined>
  pulls: Array<OpenPullRequest>
  /** Pull requests no longer open: their final state for pullStatus. */
  ended?: Map<number, 'merged' | 'closed'>
  /** Verified commands the host returns. `kind` defaults to `review`. */
  commands: Array<{
    id: string
    number: number
    createdAt: string
    kind?: CommandKind
    actorId?: string
  }>
  /** Conversation comments Rook posted, by key. */
  comments: Array<{ number: number; key: string; body: string; id: string }>
  /** Answer the next comment writes with this instead of posting. */
  commentImpl?: (write: HostWrite, delivery: WriteDelivery) => Promise<WriteReceipt | undefined>
  published: Array<Review>
  /** What publish reports as posted inline. Defaults to each finding with fingerprint `fp:<title>`. */
  publishReceipt?: (review: Review) => PublishReceipt
  /** Rook's finding threads on the host. */
  threads: Array<{
    id: string
    rootId: string
    fingerprint: string
    createdAt: string
    resolved: boolean
    replies: Array<{ key: string; body: string }>
    /** A person commented after the review began. */
    disputed?: boolean
    /** The host refuses to resolve it. */
    denyResolve?: boolean
  }>
  /** Listing threads fails with this. */
  threadsError?: Error
  /** Every thread write, in order, for duplicate checks. */
  threadWrites: Array<string>
  /** Answer a thread write with this instead of the default behaviour. */
  threadImpl?: (
    kind: 'reply' | 'resolve',
    guard: ThreadGuard,
    delivery: WriteDelivery,
  ) => Promise<WriteReceipt | undefined>
  /** People's replies in Rook's threads that the host reports as addressed to Rook. */
  replies: Array<ThreadReply>
  /** The `since` of every reply lookup, in call order. */
  replyLookups: Array<string>
  /** Answer reply lookups with this instead, for failures and incomplete lists. */
  repliesImpl?: (since: string) => Promise<{ replies: Array<ThreadReply>; complete: boolean }>
  /** Thread history per reply ID. Missing means a default question; null means deleted. */
  messages: Map<string, ThreadHistory | null>
  /** Every answer the reviewer was asked for, in call order. */
  answers: Array<AnswerInput>
  answerImpl?: (input: AnswerInput, signal: AbortSignal) => Promise<AnswerResult>
  reviews: Array<ReviewInput>
  /** Operator limits passed with each review, in call order. */
  budgets: Array<ReviewLimits>
  /** Full options of each review call, in call order (budget, path filters, resume, checkpoint). */
  options: Array<ReviewOptions>
  publishError?: Error
  reviewImpl?: (
    input: ReviewInput,
    signal: AbortSignal,
    options: ReviewOptions,
  ) => Promise<ReviewResult>
  appSlug?: string
  connectCalls: Array<AppConfig>
  providerTests: Array<ModelConfig>
  /** Provider metadata requests the server made (never real network traffic). */
  modelRequests: Array<{ url: string; init: RequestInit }>
  /** Answer for `GET <base>/models`; by default the endpoint does not support it (404). */
  modelsImpl?: (url: string, init: RequestInit) => Response | Promise<Response>
  /** Repository IDs whose open pull requests were listed, in call order (one per poll). */
  pollCalls: Array<string>
  /** Optional hook into the pull request listing, e.g. to hold a poll open. */
  pullsImpl?: (repositoryId: string) => Promise<void>
  /** Webhook configurations sent to the host. */
  webhookConfigs: Array<{ url: string; secret: string }>
  /** Answers for App manifest codes. */
  registrations: Map<string, { appId: string; slug: string; webhookSecret?: string }>
  repositoryCalls: number
  /** Repositories the host lists; defaults to two synthetic ones. */
  hostRepos?: Array<Repository>
}

export const fakeEngines = (state: FakeState): Engines => ({
  reviewer: {
    review: (input, options) =>
      Effect.tryPromise({
        try: async (signal) => {
          state.reviews.push(input)
          state.budgets.push(options.budget)
          state.options.push(options)
          if (state.reviewImpl) {
            return state.reviewImpl(input, signal, options)
          }
          const steps: Array<Progress> = [
            {
              phase: 'investigating',
              message: 'Reading files',
              tool: 'readFile',
              path: 'src/a.ts',
            },
            { phase: 'verifying', message: 'Verifying', completed: 1, total: 1 },
          ]
          for (const step of steps) {
            input.onProgress?.(step)
          }
          input.onContext?.({
            diff: 'diff --git a/src/a.ts b/src/a.ts\n+return null',
            policy: ['AGENTS.md'],
          })
          return result(true)
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),
    answer: (input) =>
      Effect.promise(async (signal) => {
        state.answers.push(input)
        if (state.answerImpl) {
          return state.answerImpl(input, signal)
        }
        return {
          ok: true,
          reply: 'The cache in `src/a.ts` is created per request, so it never goes stale.',
          usage: { requests: 2, toolCalls: 1, inputTokens: 900, outputTokens: 120 },
        } satisfies AnswerResult
      }),
    testProvider: (config) => {
      state.providerTests.push(config)
      return Effect.succeed([{ name: 'tool round-trip', ok: true }])
    },
  },
  hosts: [
    githubHost({
      connect: async (config) => {
        state.connectCalls.push(config)
        return { slug: state.appSlug ?? 'rook-test-app' }
      },
      repositories: async () => {
        state.repositoryCalls++
        return state.hostRepos ?? [repo, { ...repo, id: '102', fullName: 'example/gadgets' }]
      },
      reviewConfig: async (_config, _repo, baseSha) => state.reviewConfig?.(baseSha),
      pulls: async (_config, r) => {
        state.pollCalls.push(r.id)
        await state.pullsImpl?.(r.id)
        return state.pulls
      },
      pullDescription: async (_config, _repo, number) =>
        state.pulls.find((item) => item.number === number)?.description,
      pullStatus: async (_config, _repo, number) => {
        const ended = state.ended?.get(number)
        if (ended) {
          return { state: ended, headSha: sha(2), baseSha: sha(1) }
        }
        const p = state.pulls.find((item) => item.number === number)
        if (!p) {
          throw new Error('PR unavailable')
        }
        return {
          state: p.draft ? 'draft' : 'open',
          headSha: p.headSha,
          baseSha: p.baseSha,
          ...(p.authorId ? { authorId: p.authorId } : null),
        }
      },
      withSnapshot: async (_config, _repo, _pr, _signal, run) => run('/nonexistent/synthetic'),
      publication: (review) => ({
        body: `Summary for ${review.repo}#${review.pr.number}`,
        comments: (review.result?.findings ?? []).map((f) => ({
          path: f.path,
          line: f.line,
          body: f.title,
        })),
      }),
      publishOnce: async (_config, _repo, review, approval) => {
        approval.onWrite()
        if (state.publishError) {
          throw state.publishError
        }
        state.published.push(review)
      },
      publish: async (_config, _repo, review) => {
        if (state.publishError) {
          throw state.publishError
        }
        state.published.push(review)
        return (
          state.publishReceipt?.(review) ?? {
            inline: (review.result?.findings ?? []).map((f) => ({
              path: f.path,
              line: f.line,
              title: f.title,
              fingerprint: `fp:${f.title}`,
            })),
          }
        )
      },
      findingThreads: async () => {
        if (state.threadsError) {
          throw state.threadsError
        }
        return {
          threads: state.threads.map(({ id, rootId, fingerprint, createdAt, resolved }) => ({
            id,
            rootId,
            fingerprint,
            createdAt,
            resolved,
          })),
          complete: true,
        }
      },
      replyInThread: async (_config, _repo, guard, body, delivery) => {
        const custom = await state.threadImpl?.('reply', guard, delivery)
        if (custom) {
          return custom
        }
        const thread = state.threads.find((t) => t.id === guard.threadId)
        if (delivery.reconcileOnly) {
          return thread?.replies.some((r) => r.key === guard.key)
            ? { status: 'sent', remoteId: `reply:${guard.key}` }
            : { status: 'missing' }
        }
        if (!thread) {
          return { status: 'stale', reason: 'missing' }
        }
        if (thread.resolved) {
          return { status: 'stale', reason: 'resolved' }
        }
        if (thread.disputed && guard.quietSince) {
          return { status: 'stale', reason: 'disputed' }
        }
        const live = state.pulls.find((p) => p.number === guard.number)
        if (guard.headSha && live?.headSha !== guard.headSha) {
          return { status: 'stale', reason: 'moved' }
        }
        if (!(await delivery.beforeWrite())) {
          return { status: 'stale' }
        }
        state.threadWrites.push(`reply:${thread.id}`)
        thread.replies.push({ key: guard.key, body })
        return { status: 'sent', remoteId: `reply:${guard.key}` }
      },
      resolveThread: async (_config, _repo, guard, delivery) => {
        const custom = await state.threadImpl?.('resolve', guard, delivery)
        if (custom) {
          return custom
        }
        const thread = state.threads.find((t) => t.id === guard.threadId)
        if (delivery.reconcileOnly) {
          return thread?.resolved ? { status: 'sent', remoteId: thread.id } : { status: 'missing' }
        }
        if (!thread) {
          return { status: 'stale', reason: 'missing' }
        }
        if (thread.resolved) {
          return { status: 'stale', reason: 'resolved' }
        }
        if (!(await delivery.beforeWrite())) {
          return { status: 'stale' }
        }
        state.threadWrites.push(`resolve:${thread.id}`)
        if (thread.denyResolve) {
          return { status: 'denied' }
        }
        thread.resolved = true
        return { status: 'sent', remoteId: thread.id }
      },
      threadReplies: async (_config, _repo, since) => {
        state.replyLookups.push(since)
        return state.repliesImpl
          ? state.repliesImpl(since)
          : { replies: state.replies, complete: true }
      },
      threadMessages: async (_config, _repo, _number, _rootId, replyId) => {
        const known = state.messages.get(replyId)
        if (known === null) {
          return undefined
        }
        return (
          known ?? {
            withheld: 0,
            messages: [
              { rook: true, login: 'rook-test-app[bot]', text: 'Null dereference', createdAt: '' },
              { rook: false, login: 'maintainer', text: 'Is this still a problem?', createdAt: '' },
            ],
          }
        )
      },
      reportProgress: async () => ({ status: 'unsupported' }),
      commands: async () =>
        state.commands.map((c) => ({ kind: 'review' as const, actorId: '1', ...c })),
      comment: async (_config, _repo, write, delivery) => {
        const custom = await state.commentImpl?.(write, delivery)
        if (custom) {
          return custom
        }
        if (delivery.reconcileOnly) {
          const found = state.comments.find((c) => c.key === write.key)
          return found ? { status: 'sent', remoteId: found.id } : { status: 'missing' }
        }
        if (!(await delivery.beforeWrite())) {
          return { status: 'stale' }
        }
        const id = String(9000 + state.comments.length)
        state.comments.push({ ...write, id })
        return { status: 'sent', remoteId: id }
      },
      configureWebhook: async (_config, hook) => {
        state.webhookConfigs.push(hook)
      },
      verifyWebhook,
      completeRegistration: async (code) => {
        const found = state.registrations.get(code)
        state.registrations.delete(code)
        if (!found) {
          throw new Error('Not Found')
        }
        return {
          connection: { appId: found.appId, privateKey: FAKE_KEY },
          slug: found.slug,
          ...(found.webhookSecret ? { webhookSecret: found.webhookSecret } : null),
        }
      },
    }),
  ],
})

export const newState = (): FakeState => ({
  pulls: [pr(5, 2)],
  commands: [],
  comments: [],
  threads: [],
  threadWrites: [],
  replies: [],
  replyLookups: [],
  messages: new Map(),
  answers: [],
  published: [],
  reviews: [],
  budgets: [],
  options: [],
  connectCalls: [],
  providerTests: [],
  modelRequests: [],
  pollCalls: [],
  webhookConfigs: [],
  registrations: new Map(),
  repositoryCalls: 0,
})

/** Stub for provider metadata discovery: records the request, never touches the network. */
export const fakeFetch =
  (state: FakeState): Fetcher =>
  async (url, init) => {
    state.modelRequests.push({ url, init })
    return state.modelsImpl
      ? state.modelsImpl(url, init)
      : new Response('{"error":"not found"}', { status: 404 })
  }

export const tempDir = () => mkdtempSync(join(tmpdir(), 'rook-server-test-'))
export const removeDir = (dir: string) => rmSync(dir, { recursive: true, force: true })

export const testConfig = (dataDir: string, env: Record<string, string> = {}): ServerConfig =>
  loadConfig(
    {
      ROOK_DATA_DIR: dataDir,
      ROOK_PORT: '0',
      ROOK_HOST: '127.0.0.1',
      ROOK_WEB_DIST: join(dataDir, 'web'),
      ...env,
    },
    (path) => readFileSync(path, 'utf8'),
  )

export const silent = () => undefined

export const startTest = (
  config: ServerConfig,
  state: FakeState,
  extra: Partial<StartOptions> = {},
): Promise<Running> =>
  start({
    config,
    engines: fakeEngines(state),
    log: silent,
    worker: false,
    poller: false,
    fetch: fakeFetch(state),
    ...extra,
  })

/** Minimal cookie-aware client that sends same-origin headers like a browser. */
export class Client {
  cookie = ''
  constructor(
    readonly base: string,
    readonly headers: Record<string, string> = {},
  ) {}

  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(this.base + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json', origin: this.base } : null),
        ...(this.cookie ? { cookie: this.cookie } : null),
        ...this.headers,
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : null),
    })
    const setCookies = response.headers.getSetCookie()
    for (const value of setCookies) {
      const [pair] = value.split(';')
      const [name, val] = pair.split('=')
      const jar = new Map(
        this.cookie
          .split('; ')
          .filter(Boolean)
          .map((c): [string, string] => {
            const [k = '', v = ''] = c.split('=')
            return [k, v]
          }),
      )
      if (!val || /max-age=0/i.test(value)) {
        jar.delete(name)
      } else {
        jar.set(name, val)
      }
      this.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    }
    const text = await response.text()
    let json: any
    try {
      json = text ? JSON.parse(text) : undefined
    } catch {
      json = text
    }
    return { status: response.status, json, headers: response.headers }
  }
  get = (path: string, headers?: Record<string, string>) =>
    this.req('GET', path, undefined, headers)
  post = (path: string, body: unknown = {}, headers?: Record<string, string>) =>
    this.req('POST', path, body, headers)
  patch = (path: string, body: unknown) => this.req('PATCH', path, body)
  del = (path: string) => this.req('DELETE', path, {})
}

/** Read SSE frames until `count` data messages arrive or the timeout passes. */
export const readEvents = async (
  url: string,
  headers: Record<string, string>,
  count: number,
  timeoutMs = 3000,
): Promise<{ status: number; events: Array<{ id?: number; data: any }>; ended: boolean }> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const events: Array<{ id?: number; data: any }> = []
  let ended = false
  try {
    const response = await fetch(url, { headers, signal: controller.signal })
    if (response.status !== 200 || !response.body) {
      return { status: response.status, events, ended: true }
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (events.length < count) {
      const { done, value } = await reader.read()
      if (done) {
        ended = true
        break
      }
      buffer += decoder.decode(value, { stream: true })
      let index: number
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        let id: number | undefined
        let data: string | undefined
        for (const line of frame.split('\n')) {
          if (line.startsWith('id: ')) {
            id = Number(line.slice(4))
          }
          if (line.startsWith('data: ')) {
            data = line.slice(6)
          }
        }
        if (data !== undefined) {
          events.push({ ...(id !== undefined ? { id } : null), data: JSON.parse(data) })
        }
      }
    }
    controller.abort()
    return { status: 200, events, ended }
  } catch {
    return { status: 200, events, ended }
  } finally {
    clearTimeout(timer)
  }
}

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })

export const waitFor = async (predicate: () => Promise<boolean> | boolean, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) {
      return
    }
    await sleep(20)
  }
  throw new Error('waitFor timed out')
}
