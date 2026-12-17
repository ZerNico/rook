/* eslint-disable quality/no-unsafe-dictionary-type -- synthetic GitHub JSON payloads */
import { describe, expect, it } from 'vitest'
import { isReviewCommand, parseCommand } from '../src/commands'
import { CONFIG, FakeGitHub, REPO, SLUG, pullPayload, setup, user } from './fake'

const SINCE = '2026-12-13T09:00:00Z'

function comment(
  id: number,
  login: string,
  body: string | null,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    user: user(login),
    body,
    created_at: '2026-12-13T10:00:00Z',
    issue_url: 'https://api.github.com/repos/acme/widgets/issues/5',
    author_association: 'MEMBER',
    ...over,
  }
}

function world() {
  const fake = new FakeGitHub()
  fake.roles.set('alice', 'write')
  fake.roles.set('olivia', 'admin')
  fake.roles.set('mia', 'maintain')
  fake.roles.set('reader', 'read')
  fake.roles.set('triager', 'triage')
  return fake
}

const at = (createdAt: string) => ({ number: 5, createdAt, kind: 'review', actorId: '1' })

describe('isReviewCommand', () => {
  it.each([
    ['/rook review', true],
    ['  /rook review  ', true],
    ['/ROOK Review', true],
    [`@${SLUG} review`, true],
    [`@${SLUG.toUpperCase()} review`, true],
    ['Thanks!\n\n/rook review\n\nmore text', true],
    ['/rook review please', false],
    ['please /rook review', false],
    ['/rookreview', false],
    ['/rook  reviews', false],
    ['@someone-else review', false],
    ['> /rook review', false],
    ['> quoted\n>\n> /rook review', false],
    ['    /rook review', false],
    ['\t/rook review', false],
    ['`/rook review`', false],
    ['```\n/rook review\n```', false],
    ['~~~\n/rook review\n~~~', false],
    ['```\nunclosed\n/rook review', false],
    ['<!-- /rook review -->', false],
    ['<!--\n/rook review\n-->', false],
    ['/rook\u200breview', false],
    ['/rook\nreview', false],
    ['', false],
  ])('%j -> %s', (body, expected) => {
    expect(isReviewCommand(body, SLUG)).toBe(expected)
  })

  it('accepts configured aliases and ignores malformed ones', () => {
    expect(isReviewCommand('@rook review', SLUG)).toBe(false)
    expect(isReviewCommand('@rook review', SLUG, ['@rook'])).toBe(true)
    expect(isReviewCommand('@rook review', SLUG, ['rook', '@ro ok'])).toBe(false)
  })

  it('counts a command after a closed fence', () => {
    expect(isReviewCommand('```\ncode\n```\n/rook review', SLUG)).toBe(true)
  })
})

describe('parseCommand', () => {
  it.each([
    ['/rook review', 'review'],
    ['/rook full review', 'full-review'],
    [`@${SLUG} Full  Review`, 'full-review'],
    ['Looks good.\n\n/rook full review', 'full-review'],
    ['/rook pause', 'pause'],
    [' /ROOK Pause \n', 'pause'],
    [`@${SLUG} resume`, 'resume'],
    ['/rook resolve', 'resolve'],
    ['/rook help', 'help'],
    // Whole-comment verbs never share a comment with anything else.
    ['Please stop.\n/rook pause', undefined],
    ['/rook pause\n/rook resume', undefined],
    ['/rook pause now', undefined],
    ['> /rook pause', undefined],
    ['`/rook resolve`', undefined],
    ['<!-- x -->/rook resolve', undefined],
    ['/rook resolve<!-- hidden -->', undefined],
    ['```\n/rook help\n```', undefined],
    ['/rook\tpause', 'pause'],
    ['/rook\u00a0pause', undefined],
    ['/rook pause\u200b', undefined],
    // One request per comment.
    ['/rook review\n/rook full review', undefined],
    ['/rook review\n/rook review', undefined],
    ['/rook review\n/rook pause', undefined],
    ['/rook fullreview', undefined],
    ['/rook full', undefined],
    ['/rook configuration', undefined],
  ])('%j -> %s', (body, expected) => {
    expect(parseCommand(body, SLUG)).toBe(expected)
  })

  it('keeps configured aliases to the review command', () => {
    expect(parseCommand('@rook review', SLUG, ['@rook'])).toBe('review')
    expect(parseCommand('@rook full review', SLUG, ['@rook'])).toBeUndefined()
    expect(parseCommand('@rook pause', SLUG, ['@rook'])).toBeUndefined()
  })
})

describe('commands()', () => {
  it('returns every verb with the commenter’s immutable ID', async () => {
    const fake = world()
    fake.repoComments = [
      comment(21, 'alice', '/rook pause', { user: { ...user('alice'), id: 4242 } }),
      comment(22, 'alice', '/rook full review'),
      comment(23, 'alice', '/rook help', { user: { ...user('alice'), id: 0 } }),
    ]
    const found = await setup(fake).api.commands(CONFIG, REPO, SINCE)
    expect(found.map((c) => [c.id, c.kind, c.actorId])).toEqual([
      ['21', 'pause', '4242'],
      ['22', 'full-review', '1'],
    ])
  })

  it('orders same-second comments by numeric ID, not as text', async () => {
    const fake = world()
    fake.repoComments = [comment(100, 'alice', '/rook pause'), comment(99, 'alice', '/rook resume')]
    const found = await setup(fake).api.commands(CONFIG, REPO, SINCE)
    expect(found.map((c) => c.kind)).toEqual(['resume', 'pause'])
  })

  it('returns verified maintainer requests in order and only once per comment', async () => {
    const fake = world()
    fake.repoComments = [
      comment(12, 'olivia', `@${SLUG} review`, { created_at: '2026-12-13T10:05:00Z' }),
      comment(11, 'alice', '/rook review'),
      comment(13, 'mia', '/rook review', { created_at: '2026-12-13T10:05:00Z' }),
    ]
    const { api } = setup(fake)
    expect(await api.commands(CONFIG, REPO, SINCE)).toEqual([
      { id: '11', ...at('2026-12-13T10:00:00Z') },
      { id: '12', ...at('2026-12-13T10:05:00Z') },
      { id: '13', ...at('2026-12-13T10:05:00Z') },
    ])
  })

  it('ignores people without maintainer permission, even if they claim to be members', async () => {
    const fake = world()
    fake.roles.set('mallory', 'read')
    fake.repoComments = [
      comment(1, 'reader', '/rook review'),
      comment(2, 'triager', '/rook review'),
      comment(3, 'mallory', '/rook review'),
      comment(4, 'stranger', '/rook review'), // not a collaborator: 404
      comment(5, 'contrib', '/rook review', { author_association: 'CONTRIBUTOR' }), // never even looked up
      comment(6, 'first', '/rook review', { author_association: 'FIRST_TIME_CONTRIBUTOR' }),
    ]
    const { api, fake: f } = setup(fake)
    expect(await api.commands(CONFIG, REPO, SINCE)).toEqual([])
    expect(
      f.calls.some((c) => c.params.username === 'contrib' || c.params.username === 'first'),
    ).toBe(false)
  })

  it('ignores bots (including Rook itself), quoted text and code', async () => {
    const fake = world()
    fake.roles.set('rook-test-app[bot]', 'write')
    fake.repoComments = [
      comment(1, 'rook-test-app[bot]', '/rook review', { user: user('rook-test-app[bot]', 'Bot') }),
      comment(2, 'alice', '> /rook review'),
      comment(3, 'alice', '```\n/rook review\n```'),
      comment(4, 'alice', 'run /rook review now'),
      comment(5, 'alice', null),
      comment(6, 'alice', '/rook review', { user: null }),
    ]
    expect(await setup(fake).api.commands(CONFIG, REPO, SINCE)).toEqual([])
  })

  it('ignores comments that are not on an open pull request of this repository', async () => {
    const fake = world()
    fake.pulls = [pullPayload({ number: 5 }), pullPayload({ number: 6, state: 'closed' })]
    fake.repoComments = [
      comment(1, 'alice', '/rook review', {
        issue_url: 'https://api.github.com/repos/acme/widgets/issues/6',
      }), // closed
      comment(2, 'alice', '/rook review', {
        issue_url: 'https://api.github.com/repos/acme/widgets/issues/99',
      }), // plain issue
      comment(3, 'alice', '/rook review', {
        issue_url: 'https://api.github.com/repos/other/widgets/issues/5',
      }),
      comment(4, 'alice', '/rook review', {
        issue_url: 'https://evil.example/repos/acme/widgets/issues/5',
      }),
      comment(5, 'alice', '/rook review'),
    ]
    expect((await setup(fake).api.commands(CONFIG, REPO, SINCE)).map((c) => c.id)).toEqual(['5'])
  })

  it('only counts comments created since the cursor (edits of old comments do not trigger)', async () => {
    const fake = world()
    fake.repoComments = [
      comment(1, 'alice', '/rook review', { created_at: '2026-12-13T08:59:59Z' }),
      comment(2, 'alice', '/rook review', { created_at: '2026-12-13T09:00:00Z' }),
      comment(3, 'alice', '/rook review', { created_at: 'garbage' }),
    ]
    const { api, fake: f } = setup(fake)
    expect((await api.commands(CONFIG, REPO, SINCE)).map((c) => c.id)).toEqual(['2'])
    expect(
      f.calls[f.calls.findIndex((c) => c.route.endsWith('issues/comments'))].params.since,
    ).toBe(SINCE)
  })

  it('is cheap: one list request, one lookup per person and per pull request', async () => {
    const fake = world()
    fake.repoComments = Array.from({ length: 30 }, (_, i) =>
      comment(100 + i, 'alice', '/rook review'),
    )
    const { api, fake: f } = setup(fake)
    expect(await api.commands(CONFIG, REPO, SINCE)).toHaveLength(30)
    expect(f.count('GET /repos/{owner}/{repo}/collaborators/{username}/permission')).toBe(1)
    expect(f.count('GET /repos/{owner}/{repo}/pulls/{pull_number}')).toBe(1)
    expect(f.count('GET /repos/{owner}/{repo}/issues/comments')).toBe(1)
  })

  it('deduplicates repeated comment ids and rejects an invalid cursor', async () => {
    const fake = world()
    fake.repoComments = [comment(1, 'alice', '/rook review'), comment(1, 'alice', '/rook review')]
    const { api } = setup(fake)
    expect(await api.commands(CONFIG, REPO, SINCE)).toHaveLength(1)
    await expect(api.commands(CONFIG, REPO, 'yesterday-ish')).rejects.toMatchObject({
      code: 'invalid_input',
    })
  })

  it('fails (and advances nothing) when a permission lookup errors', async () => {
    const fake = world()
    fake.repoComments = [comment(1, 'alice', '/rook review')]
    fake.fail(
      (c) => c.route.includes('collaborators'),
      new (await import('../src/errors')).HttpError(500, 'boom'),
      { times: 5 },
    )
    await expect(setup(fake).api.commands(CONFIG, REPO, SINCE)).rejects.toMatchObject({
      status: 500,
    })
  })
})
