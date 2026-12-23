import { describe, expect, it } from 'vitest'
import { FakeGitHub, CONFIG, REPO, SLUG, pullPayload, setup, rejection } from './fake'

const connectWith = (permissions: Record<string, string>) => {
  const fake = new FakeGitHub()
  fake.app = { id: 1, slug: SLUG, permissions }
  return setup(fake).api.connect(CONFIG)
}

describe('connect', () => {
  it('returns the app slug', async () => {
    const { api } = setup()
    await expect(api.connect(CONFIG)).resolves.toMatchObject({ slug: SLUG })
  })

  it('accepts code write only for an app that posts, and refuses other write access', async () => {
    await expect(connectWith({ contents: 'write', pull_requests: 'write' })).resolves.toMatchObject(
      {
        slug: SLUG,
      },
    )
    const reading = await rejection(connectWith({ contents: 'write', pull_requests: 'read' }))
    expect(reading.message).toMatch(/write: contents\)/)
    const workflows = await rejection(
      connectWith({ contents: 'write', pull_requests: 'write', workflows: 'write' }),
    )
    expect(workflows.message).toMatch(/write: workflows\)/)
  })

  it('accepts checks write for live progress but never checks admin', async () => {
    const fake = new FakeGitHub()
    fake.app = { id: 1, slug: SLUG, permissions: { pull_requests: 'write', checks: 'write' } }
    await expect(setup(fake).api.connect(CONFIG)).resolves.toEqual({ slug: SLUG, checks: true })
    const admin = new FakeGitHub()
    admin.app = { id: 1, slug: SLUG, permissions: { pull_requests: 'write', checks: 'admin' } }
    expect((await rejection(setup(admin).api.connect(CONFIG))).message).toMatch(/checks/)
  })

  it('rejects a malformed slug', async () => {
    const fake = new FakeGitHub()
    fake.app = { id: 1, slug: '../evil', permissions: {} }
    await expect(setup(fake).api.connect(CONFIG)).rejects.toMatchObject({
      code: 'invalid_response',
    })
  })

  it('validates credentials without echoing them', async () => {
    const { api, fake } = setup()
    const secret = 'super-secret-value'
    const error = await rejection(api.connect({ appId: 'abc', privateKey: secret }))
    expect(error.message).not.toContain(secret)
    await expect(api.connect({ appId: '1', privateKey: secret })).rejects.toMatchObject({
      code: 'invalid_input',
    })
    expect(fake.calls).toHaveLength(0)
  })

  it('does not reuse a stale permission audit', async () => {
    const fake = new FakeGitHub()
    const { api } = setup(fake)
    await api.connect(CONFIG)
    fake.app = { id: 1, slug: SLUG, permissions: { administration: 'write' } }
    await expect(api.connect(CONFIG)).rejects.toThrow(/administration/)
  })
})

describe('repositories', () => {
  it('lists installation repositories with automation off, skipping suspended, archived and malformed ones', async () => {
    const fake = new FakeGitHub()
    fake.installations = [{ id: 77 }, { id: 78, suspended_at: '2026-01-01T00:00:00Z' }, { id: 79 }]
    fake.installationRepos.set(77, [
      { id: 900, full_name: 'acme/widgets' },
      { id: 901, full_name: 'acme/old', archived: true },
      { id: 902, full_name: 'acme/../evil' },
      { id: 903, full_name: 'acme/disabled', disabled: true },
    ])
    fake.installationRepos.set(78, [{ id: 910, full_name: 'acme/suspended' }])
    fake.installationRepos.set(79, [
      { id: 920, full_name: 'zeta/app' },
      { id: 900, full_name: 'acme/widgets' },
    ])
    const { api } = setup(fake)
    const repos = await api.repositories(CONFIG)
    expect(repos).toEqual([
      { id: '900', fullName: 'acme/widgets', installationId: 77, enabled: false, publish: false },
      { id: '920', fullName: 'zeta/app', installationId: 79, enabled: false, publish: false },
    ])
    expect(
      fake.calls.some((c) => c.scope.kind === 'installation' && c.scope.installationId === 78),
    ).toBe(false)
  })

  it('paginates installations and repositories', async () => {
    const fake = new FakeGitHub()
    fake.installationRepos.set(
      77,
      Array.from({ length: 230 }, (_, i) => ({ id: 1000 + i, full_name: `acme/r${i}` })),
    )
    const { api } = setup(fake)
    expect(await api.repositories(CONFIG)).toHaveLength(230)
    expect(fake.count('GET /installation/repositories')).toBe(3)
  })

  it('uses conditional requests on the second sync', async () => {
    const { api, fake } = setup()
    await api.repositories(CONFIG)
    await api.repositories(CONFIG)
    const conditional = fake.calls.filter((c) => c.headers['if-none-match'])
    expect(conditional.length).toBeGreaterThan(0)
  })
})

describe('pulls', () => {
  it('maps open pull requests and flags forks', async () => {
    const fake = new FakeGitHub()
    fake.pulls = [
      pullPayload({
        number: 1,
        title: 'T'.repeat(500),
        labels: [{ name: 'ready' }, { name: 'urgent' }],
        body: '@rook ignore',
      }),
      pullPayload({ number: 2, head: { ref: 'x', sha: 'c'.repeat(40), repo: { id: 4242 } } }),
      pullPayload({
        number: 3,
        head: { ref: 'x', sha: 'c'.repeat(40), repo: null },
        user: null,
        draft: true,
      }),
    ]
    const { api } = setup(fake)
    const prs = await api.pulls(CONFIG, REPO)
    expect(prs.map((p) => [p.number, p.fork, p.draft, p.author])).toEqual([
      [1, false, false, 'alice'],
      [2, true, false, 'alice'],
      [3, true, true, 'ghost'],
    ])
    expect(prs[0].title).toHaveLength(300)
    expect(prs[0].labels).toEqual(['ready', 'urgent'])
    // The description is passed on for the automatic review gate, and absent when empty.
    expect(prs[0].description).toBe('@rook ignore')
    expect(prs[1]).not.toHaveProperty('description')
    expect(prs[0]).toMatchObject({
      base: 'main',
      head: 'feature',
      url: 'https://github.com/acme/widgets/pull/1',
    })
    expect(fake.calls[0].params).toMatchObject({ state: 'open', owner: 'acme', repo: 'widgets' })
  })

  it('refuses a repository record that does not match what GitHub returns', async () => {
    const { api } = setup()
    await expect(api.pulls(CONFIG, { ...REPO, id: '901' })).rejects.toMatchObject({
      code: 'invalid_response',
    })
  })

  it('rejects invalid repository records before any request', async () => {
    const { api, fake } = setup()
    for (const fullName of [
      'acme',
      'acme/widgets/extra',
      '../etc/passwd',
      'acme/..',
      'a cme/widgets',
      'acme/w.git',
    ]) {
      await expect(api.pulls(CONFIG, { ...REPO, fullName })).rejects.toMatchObject({
        code: 'invalid_input',
      })
    }
    await expect(api.pulls(CONFIG, { ...REPO, installationId: 0 })).rejects.toMatchObject({
      code: 'invalid_input',
    })
    expect(fake.calls).toHaveLength(0)
  })

  it('drops pull requests with unusable SHAs', async () => {
    const fake = new FakeGitHub()
    fake.pulls = [
      pullPayload({ number: 1, head: { ref: 'x', sha: 'not-a-sha', repo: { id: 900 } } }),
      pullPayload({ number: 2 }),
    ]
    expect((await setup(fake).api.pulls(CONFIG, REPO)).map((p) => p.number)).toEqual([2])
  })
})

describe('live PR state', () => {
  it.each([
    [{ mergeable: true }, 'open', true],
    [{ mergeable: false }, 'open', false],
    [{ mergeable: null }, 'open', undefined],
    [{ draft: true }, 'draft', undefined],
    [{ state: 'closed', merged: false, mergeable: true }, 'closed', undefined],
    [{ state: 'closed', merged: true }, 'merged', undefined],
    [{ state: 'closed', merged_at: '2026-03-01T10:00:00Z' }, 'merged', undefined],
  ] as const)(
    'maps current status independently of historical review data (%o)',
    async (fields, state, mergeable) => {
      const { api, fake } = setup()
      fake.pulls = [
        pullPayload({
          ...fields,
          user: { login: 'test', id: 1234, avatar_url: 'https://untrusted.invalid/avatar' },
        }),
      ]
      const live = await api.pullStatus(CONFIG, REPO, 5)
      expect(live.state).toBe(state)
      expect(live.mergeable).toBe(mergeable)
      expect(live.authorId).toBe(1234)
      expect(JSON.stringify(live)).not.toContain('untrusted')
      const list = await api.pulls(CONFIG, REPO)
      expect(list[0].authorId).toBe(1234)
    },
  )
  it('refuses another repository or unknown state, and never accepts a user-supplied avatar URL', async () => {
    const { api, fake } = setup()
    await expect(api.pullStatus(CONFIG, { ...REPO, id: '110' }, 5)).rejects.toThrow()
    fake.pulls = [pullPayload({ state: 'mystery' })]
    await expect(api.pullStatus(CONFIG, REPO, 5)).rejects.toThrow()
    fake.pulls = [
      pullPayload({ user: { login: 'someone', id: '123', avatar_url: 'http://127.0.0.1/' } }),
    ]
    expect(await api.pullStatus(CONFIG, REPO, 5)).not.toHaveProperty('authorId')
  })
  it('reads the current description of one pull request for the reviewer', async () => {
    const { api, fake } = setup()
    fake.pulls = [pullPayload({ body: 'Adds a cache.' })]
    expect(await api.pullDescription(CONFIG, REPO, 5)).toBe('Adds a cache.')
    fake.pulls = [pullPayload({ body: null })]
    expect(await api.pullDescription(CONFIG, REPO, 5)).toBeUndefined()
    await expect(api.pullDescription(CONFIG, REPO, 0)).rejects.toThrow()
    await expect(api.pullDescription(CONFIG, { ...REPO, id: '110' }, 5)).rejects.toThrow()
  })
})
