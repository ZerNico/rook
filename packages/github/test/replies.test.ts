import { describe, expect, it } from 'vitest'
import { HttpError } from '../src/errors'
import { CONFIG, FakeGitHub, REPO, pullPayload, setup, user } from './fake'

const KEY = 'c'.repeat(32)
const write = { number: 5, key: KEY, body: 'Rook queued a review of `aaaaaaa`.' }

const delivery = (log: Array<string> = []) => ({
  reconcileOnly: false,
  beforeWrite: async () => {
    log.push('intent')
    return true
  },
})

describe('comment()', () => {
  it('posts once with a hidden marker after recording the intent', async () => {
    const log: Array<string> = []
    const { api, fake } = setup()
    const receipt = await api.comment(CONFIG, REPO, write, delivery(log))
    expect(receipt).toEqual({ status: 'sent', remoteId: '1000' })
    expect(log).toEqual(['intent'])
    expect(fake.issueComments[0].body).toBe(
      `Rook queued a review of \`aaaaaaa\`.\n\n<!-- rook:ack:v1 key=${KEY} -->`,
    )
  })

  it('finds a reply whose answer was lost instead of posting again', async () => {
    const fake = new FakeGitHub()
    fake.fail(
      (c) => c.route.startsWith('POST /repos/{owner}/{repo}/issues'),
      new HttpError(502, 'Bad gateway'),
      { afterApply: true },
    )
    const { api } = setup(fake)
    expect(await api.comment(CONFIG, REPO, write, delivery())).toEqual({
      status: 'sent',
      remoteId: '1000',
    })
    // A later lookup after a restart finds the same comment and writes nothing.
    const before = fake.writes().length
    expect(await api.comment(CONFIG, REPO, write, { ...delivery(), reconcileOnly: true })).toEqual({
      status: 'sent',
      remoteId: '1000',
    })
    expect(fake.writes()).toHaveLength(before)
  })

  it('never posts during a lookup and ignores a copied marker from a person', async () => {
    const fake = new FakeGitHub()
    fake.issueComments.push({
      id: 7,
      user: user('mallory'),
      body: `copied\n\n<!-- rook:ack:v1 key=${KEY} -->`,
    })
    const { api } = setup(fake)
    expect(await api.comment(CONFIG, REPO, write, { ...delivery(), reconcileOnly: true })).toEqual({
      status: 'missing',
    })
    expect(fake.writes()).toHaveLength(0)
  })

  it('reports a definite refusal and a closed pull request without writing', async () => {
    const fake = new FakeGitHub()
    fake.fail(
      (c) => c.route.startsWith('POST /repos/{owner}/{repo}/issues'),
      new HttpError(403, 'Resource not accessible by integration'),
    )
    expect(await setup(fake).api.comment(CONFIG, REPO, write, delivery())).toEqual({
      status: 'denied',
    })
    const closed = new FakeGitHub()
    closed.pulls = [pullPayload({ state: 'closed' })]
    const log: Array<string> = []
    expect(await setup(closed).api.comment(CONFIG, REPO, write, delivery(log))).toEqual({
      status: 'stale',
    })
    expect(log).toEqual([])
    expect(closed.writes()).toHaveLength(0)
  })

  it('stops when the intent can no longer be recorded', async () => {
    const { api, fake } = setup()
    const receipt = await api.comment(CONFIG, REPO, write, {
      reconcileOnly: false,
      beforeWrite: async () => false,
    })
    expect(receipt).toEqual({ status: 'stale' })
    expect(fake.writes()).toHaveLength(0)
  })

  it('rejects keys and text it did not make', async () => {
    const { api } = setup()
    await expect(
      api.comment(CONFIG, REPO, { ...write, key: '../x' }, delivery()),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(
      api.comment(CONFIG, REPO, { ...write, body: ' ' }, delivery()),
    ).rejects.toMatchObject({ code: 'invalid_input' })
  })
})
