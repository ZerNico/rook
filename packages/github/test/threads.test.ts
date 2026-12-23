import { describe, expect, it } from 'vitest'
import { HttpError, NotSentError } from '../src/errors'
import { CONFIG, FakeGitHub, HEAD, REPO, SLUG, pullPayload, setup } from './fake'

const KEY = 'd'.repeat(32)
const OTHER = 'e'.repeat(32)
const FP = 'f'.repeat(24)
const ROOT_AT = '2026-12-13T10:00:00Z'

const rook = { __typename: 'Bot', login: SLUG }
const person = { __typename: 'User', login: 'alice' }

function world(over: Partial<FakeGitHub['threads'][number]> = {}) {
  const fake = new FakeGitHub()
  fake.threads = [
    {
      id: 'T_1',
      isResolved: false,
      comments: [
        {
          fullDatabaseId: '501',
          createdAt: ROOT_AT,
          body: `**Major** · Something\n\n<!-- rook:finding:v1 fp=${FP} -->`,
          author: rook,
        },
      ],
      ...over,
    },
  ]
  return fake
}

const guard = {
  number: 5,
  threadId: 'T_1',
  rootId: '501',
  headSha: HEAD,
  quietSince: '2026-12-13T11:00:00Z',
  respectReopen: true,
  key: KEY,
}
/** Requests that change something on GitHub. A GraphQL query is a read. */
const mutations = (fake: FakeGitHub) =>
  fake
    .writes()
    .filter((c) => !(c.route === 'POST /graphql' && String(c.params.query).startsWith('query')))

const delivery = (log: Array<string> = []) => ({
  reconcileOnly: false,
  beforeWrite: async () => {
    log.push('intent')
    return true
  },
})

describe('findingThreads()', () => {
  it('lists only threads Rook started, with their fingerprint', async () => {
    const fake = world()
    fake.threads.push({
      id: 'T_2',
      isResolved: false,
      comments: [
        {
          fullDatabaseId: '502',
          createdAt: ROOT_AT,
          body: `copy\n\n<!-- rook:finding:v1 fp=${FP} -->`,
          author: person,
        },
      ],
    })
    const { api } = setup(fake)
    expect(await api.findingThreads(CONFIG, REPO, 5)).toEqual({
      threads: [{ id: 'T_1', rootId: '501', fingerprint: FP, createdAt: ROOT_AT, resolved: false }],
      complete: true,
    })
  })

  it('fails closed when GitHub answers for another repository or with errors', async () => {
    const fake = world()
    fake.graphqlRepositoryId = 901
    await expect(setup(fake).api.findingThreads(CONFIG, REPO, 5)).rejects.toMatchObject({
      code: 'invalid_response',
    })
  })
})

describe('replyInThread() and resolveThread()', () => {
  it('replies once with a marker, then resolves', async () => {
    const log: Array<string> = []
    const { api, fake } = setup(world())
    expect(
      await api.replyInThread(CONFIG, REPO, guard, 'Rook verified the fix.', delivery(log)),
    ).toEqual({
      status: 'sent',
      remoteId: '1000',
    })
    expect(fake.reviewComments[0]).toMatchObject({
      in_reply_to_id: 501,
      body: `Rook verified the fix.\n\n<!-- rook:address:v1 key=${KEY} -->`,
    })
    // Rook's own reply doesn't count as a person disagreeing.
    expect(await api.resolveThread(CONFIG, REPO, guard, delivery(log))).toEqual({
      status: 'sent',
      remoteId: 'T_1',
    })
    expect(fake.threads[0].isResolved).toBe(true)
    expect(log).toEqual(['intent', 'intent'])
    // Only the resolve request may use a token that can write code.
    expect(
      fake.calls.filter((c) => c.scope.kind === 'installation' && c.scope.resolveIn !== undefined),
    ).toEqual([
      expect.objectContaining({
        scope: { kind: 'installation', installationId: 77, resolveIn: 900 },
        params: expect.objectContaining({
          query: expect.stringMatching(/^mutation RookResolve/),
        }),
      }),
    ])
  })

  it('leaves a thread alone after a person replied, a reopen or a new push', async () => {
    const disputed = world()
    disputed.threads[0].comments.push({
      fullDatabaseId: '600',
      createdAt: '2026-12-13T12:00:00Z',
      body: 'Not fixed yet',
      author: person,
    })
    const reopened = world()
    reopened.threads[0].comments.push({
      fullDatabaseId: '601',
      createdAt: '2026-12-13T09:00:00Z',
      body: `Rook verified the fix.\n\n<!-- rook:address:v1 key=${OTHER} -->`,
      author: rook,
    })
    const moved = world()
    moved.pulls = [
      pullPayload({ head: { ref: 'feature', sha: 'c'.repeat(40), repo: { id: 900 } } }),
    ]
    const resolved = world({ isResolved: true })
    for (const [fake, reason] of [
      [disputed, 'disputed'],
      [reopened, 'reopened'],
      [moved, 'moved'],
      [resolved, 'resolved'],
    ] as const) {
      const log: Array<string> = []
      const { api } = setup(fake)
      expect(await api.replyInThread(CONFIG, REPO, guard, 'x', delivery(log))).toEqual({
        status: 'stale',
        reason,
      })
      expect(log).toEqual([])
      expect(mutations(fake)).toEqual([])
    }
    // An explicit request may resolve a thread a person reopened.
    const { api } = setup(reopened)
    expect(
      await api.resolveThread(
        CONFIG,
        REPO,
        { ...guard, respectReopen: false, quietSince: undefined },
        delivery(),
      ),
    ).toEqual({ status: 'sent', remoteId: 'T_1' })
  })

  it('finds a reply whose answer was lost and never posts it again', async () => {
    const fake = world()
    fake.fail((c) => c.route.endsWith('/replies'), new HttpError(502, 'Bad gateway'), {
      afterApply: true,
    })
    const { api } = setup(fake)
    expect(await api.replyInThread(CONFIG, REPO, guard, 'x', delivery())).toEqual({
      status: 'sent',
      remoteId: '1000',
    })
    const writes = mutations(fake).length
    expect(
      await api.replyInThread(CONFIG, REPO, guard, 'x', { ...delivery(), reconcileOnly: true }),
    ).toEqual({ status: 'sent', remoteId: '1000' })
    expect(mutations(fake)).toHaveLength(writes)
  })

  it('reports a refused resolve, even when GitHub answers with HTTP 200 errors', async () => {
    const fake = world()
    fake.resolveErrors = [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }]
    const { api } = setup(fake)
    expect(await api.resolveThread(CONFIG, REPO, guard, delivery())).toEqual({ status: 'denied' })
    expect(fake.threads[0].isResolved).toBe(false)
  })

  it('reports a refused resolve when the installation can’t grant the token', async () => {
    const fake = world()
    fake.fail(
      (c) => c.scope.kind === 'installation' && c.scope.resolveIn !== undefined,
      new HttpError(422, 'The permissions requested are not granted to this installation.'),
    )
    const { api } = setup(fake)
    expect(await api.resolveThread(CONFIG, REPO, guard, delivery())).toEqual({ status: 'denied' })
    expect(fake.threads[0].isResolved).toBe(false)
  })

  it('tries again later when the resolve token couldn’t be requested', async () => {
    const fake = world()
    fake.fail(
      (c) => c.scope.kind === 'installation' && c.scope.resolveIn !== undefined,
      new NotSentError(new HttpError(502, 'Bad gateway')),
    )
    const { api } = setup(fake)
    expect(await api.resolveThread(CONFIG, REPO, guard, delivery())).toEqual({ status: 'retry' })
    expect(await api.resolveThread(CONFIG, REPO, guard, delivery())).toMatchObject({
      status: 'sent',
    })
  })

  it('checks a lost resolve instead of sending it again', async () => {
    const fake = world()
    fake.fail(
      (c) => c.route === 'POST /graphql' && String(c.params.query).startsWith('mutation'),
      new HttpError(0, 'socket hang up'),
      { afterApply: true },
    )
    const { api } = setup(fake)
    expect(await api.resolveThread(CONFIG, REPO, guard, delivery())).toEqual({
      status: 'sent',
      remoteId: 'T_1',
    })
    const unresolved = world()
    expect(
      await setup(unresolved).api.resolveThread(CONFIG, REPO, guard, {
        ...delivery(),
        reconcileOnly: true,
      }),
    ).toEqual({ status: 'missing' })
    expect(mutations(unresolved)).toEqual([])
  })
})
