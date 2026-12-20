import type { HostProgress, ProgressDelivery, Repository } from '@rook/core'
import { describe, expect, it } from 'vitest'
import { HttpError } from '../src/errors'
import { CHECK_NAME } from '../src/progress'
import { BASE, CONFIG, FakeGitHub, HEAD, REPO, pullPayload, review, setup, user } from './fake'

// Synthetic only: fake transport, fake repository, no network.

const POST_CHECK = 'POST /repos/{owner}/{repo}/check-runs'
const PATCH_CHECK = 'PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}'
const POST_COMMENT = 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments'
const PATCH_COMMENT = 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}'

function world(): FakeGitHub {
  const fake = new FakeGitHub()
  fake.app = {
    id: 1,
    slug: 'rook-test-app',
    permissions: { metadata: 'read', pull_requests: 'write', checks: 'write' },
  }
  return fake
}

function progress(overrides: Partial<HostProgress> = {}): HostProgress {
  return {
    runId: 'run_1',
    pr: { number: 5, base: 'main', baseSha: BASE, headSha: HEAD, draft: false, fork: false },
    phase: 'investigating',
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:01:00.000Z',
    files: { completed: 2, total: 5 },
    ...overrides,
  }
}

function delivery(overrides: Partial<ProgressDelivery> = {}) {
  const log: Array<string> = []
  const value: ProgressDelivery = {
    reconcileOnly: false,
    canWrite: async () => {
      log.push('canWrite')
      return true
    },
    beforeCreate: async () => {
      log.push('beforeCreate')
      return true
    },
    ...overrides,
  }
  return { value, log }
}

const routes = (fake: FakeGitHub) => fake.writes().map((c) => c.route)

describe('reportProgress: check run', () => {
  it('creates one pinned check per run, then updates it in place', async () => {
    const { api, fake } = setup(world())
    const d = delivery()
    const first = await api.reportProgress(
      CONFIG,
      REPO,
      'check',
      progress({ phase: 'queued' }),
      d.value,
    )
    expect(first).toEqual({ status: 'sent', remoteId: expect.any(String) })
    expect(d.log).toEqual(['canWrite', 'beforeCreate'])
    expect(fake.checkRuns).toHaveLength(1)
    expect(fake.checkRuns[0]).toMatchObject({
      name: CHECK_NAME,
      head_sha: HEAD,
      external_id: 'run_1',
      status: 'queued',
      started_at: '2026-12-13T00:00:00.000Z',
    })
    const remoteId = first.status === 'sent' ? first.remoteId : ''
    const next = await api.reportProgress(
      CONFIG,
      REPO,
      'check',
      progress(),
      delivery({ remoteId }).value,
    )
    expect(next).toEqual({ status: 'sent', remoteId })
    expect(routes(fake)).toEqual([POST_CHECK, PATCH_CHECK])
    expect(fake.checkRuns[0]).toMatchObject({ status: 'in_progress' })
    const output = JSON.stringify(fake.checkRuns[0].output)
    expect(output).toContain('2 of 5 files reviewed')
    expect(output).not.toMatch(/https?:/)

    // An identical update makes no write.
    await api.reportProgress(CONFIG, REPO, 'check', progress(), delivery({ remoteId }).value)
    expect(fake.writes()).toHaveLength(2)
  })

  it('keeps pending verification neutral without implying a code coverage gap', async () => {
    const { api, fake } = setup(world())
    await api.reportProgress(
      CONFIG,
      REPO,
      'check',
      progress({
        phase: 'incomplete',
        outcome: 'incomplete',
        verificationPending: true,
        verifications: { completed: 3, total: 3 },
        files: { completed: 2, total: 2 },
      }),
      delivery().value,
    )
    expect(fake.checkRuns[0]).toMatchObject({
      conclusion: 'neutral',
      output: { title: 'Verification pending' },
    })
    expect(JSON.stringify(fake.checkRuns[0].output)).not.toContain(
      '3 of 3 possible issues verified',
    )
  })

  it.each([
    ['success', 'success'],
    ['findings', 'neutral'],
    ['incomplete', 'neutral'],
    ['unconfirmed', 'neutral'],
    ['failure', 'failure'],
    ['cancelled', 'cancelled'],
    ['superseded', 'cancelled'],
  ] as const)(
    'maps outcome %s to conclusion %s, even for a fast run',
    async (outcome, conclusion) => {
      const { api, fake } = setup(world())
      const phase =
        outcome === 'failure'
          ? 'failed'
          : outcome === 'success' || outcome === 'findings' || outcome === 'unconfirmed'
            ? 'completed'
            : outcome
      const receipt = await api.reportProgress(
        CONFIG,
        REPO,
        'check',
        progress({ phase, outcome, findings: outcome === 'findings' ? 2 : undefined }),
        delivery().value,
      )
      expect(receipt.status).toBe('sent')
      expect(routes(fake)).toEqual([POST_CHECK])
      expect(fake.checkRuns[0]).toMatchObject({
        status: 'completed',
        conclusion,
        completed_at: '2026-12-13T00:01:00.000Z',
      })
    },
  )

  it('never rewrites a completed check with a late or different update', async () => {
    const { api, fake } = setup(world())
    await api.reportProgress(
      CONFIG,
      REPO,
      'check',
      progress({ phase: 'completed', outcome: 'success' }),
      delivery().value,
    )
    const late = await api.reportProgress(
      CONFIG,
      REPO,
      'check',
      progress(),
      delivery({ remoteId: '1' }).value,
    )
    expect(late).toEqual({ status: 'stale' })
    const other = await api.reportProgress(
      CONFIG,
      REPO,
      'check',
      progress({ phase: 'failed', outcome: 'failure' }),
      delivery().value,
    )
    expect(other).toEqual({ status: 'stale' })
    const same = await api.reportProgress(
      CONFIG,
      REPO,
      'check',
      progress({ phase: 'completed', outcome: 'success' }),
      delivery().value,
    )
    expect(same.status).toBe('sent')
    expect(routes(fake)).toEqual([POST_CHECK])
    expect(fake.checkRuns[0]).toMatchObject({ conclusion: 'success' })
  })

  it('reports unsupported without touching checks when the app lacks checks write', async () => {
    const fake = world()
    fake.app = { id: 1, slug: 'rook-test-app', permissions: { pull_requests: 'write' } }
    const { api } = setup(fake)
    const d = delivery()
    expect(await api.reportProgress(CONFIG, REPO, 'check', progress(), d.value)).toEqual({
      status: 'unsupported',
    })
    expect(fake.calls.some((c) => c.route.includes('check-runs'))).toBe(false)
    expect(d.log).toEqual([])
    // The comment channel and final publication are unaffected.
    expect(
      (await api.reportProgress(CONFIG, REPO, 'comment', progress(), delivery().value)).status,
    ).toBe('sent')
    await api.publish(CONFIG, REPO, review())
    expect(fake.issueComments).toHaveLength(1)
    expect(String(fake.issueComments[0].body)).not.toContain('rook:progress')
  })

  it('rechecks a missing checks permission at most once a minute', async () => {
    const fake = world()
    fake.app = { id: 1, slug: 'rook-test-app', permissions: { pull_requests: 'write' } }
    let clock = 1_000_000
    const { api } = setup(fake, { now: () => clock })
    const appReads = () => fake.calls.filter((c) => c.route === 'GET /app').length
    const report = async () =>
      (await api.reportProgress(CONFIG, REPO, 'check', progress(), delivery().value)).status
    expect(await report()).toBe('unsupported')
    expect(appReads()).toBe(1)
    // The operator approves Checks write on the installation.
    fake.app = world().app
    clock += 30_000
    expect(await report()).toBe('unsupported')
    expect(appReads()).toBe(1)
    clock += 31_000
    expect(await report()).toBe('sent')
    expect(appReads()).toBe(2)
    // A granted permission keeps using the ten-minute memo.
    clock += 120_000
    expect(await report()).toBe('sent')
    expect(appReads()).toBe(2)
  })

  it('treats a 403 from the installation as unsupported', async () => {
    const { api, fake } = setup(world())
    fake.fail(
      (c) => c.route === POST_CHECK,
      new HttpError(403, 'Resource not accessible by integration'),
    )
    expect(await api.reportProgress(CONFIG, REPO, 'check', progress(), delivery().value)).toEqual({
      status: 'unsupported',
    })
  })

  it('reconciles an uncertain create instead of posting again', async () => {
    const { api, fake } = setup(world())
    fake.fail((c) => c.route === POST_CHECK, new HttpError(502, 'Bad gateway'), {
      afterApply: true,
    })
    const landed = await api.reportProgress(CONFIG, REPO, 'check', progress(), delivery().value)
    expect(landed).toEqual({ status: 'sent', remoteId: String(fake.checkRuns[0].id) })

    const lost = setup(world())
    lost.fake.fail((c) => c.route === POST_CHECK, new HttpError(0, 'socket hang up'))
    expect(
      await lost.api.reportProgress(CONFIG, REPO, 'check', progress(), delivery().value),
    ).toEqual({
      status: 'retry',
    })
    // The server then asks to reconcile only: still absent means retry, never a second POST.
    const d = delivery({ reconcileOnly: true })
    expect(await lost.api.reportProgress(CONFIG, REPO, 'check', progress(), d.value)).toEqual({
      status: 'retry',
    })
    expect(lost.fake.count(POST_CHECK)).toBe(1)
    expect(d.log).toEqual([])
  })

  it('cancels a stale check even if a late success arrives after the new push', async () => {
    const { api, fake } = setup(world())
    await api.reportProgress(CONFIG, REPO, 'check', progress(), delivery().value)
    fake.pulls = [pullPayload({ head: { sha: 'f'.repeat(40) } })]
    await api.reportProgress(
      CONFIG,
      REPO,
      'check',
      progress({ phase: 'completed', outcome: 'success', findings: 0 }),
      delivery().value,
    )
    expect(fake.checkRuns[0]).toMatchObject({ status: 'completed', conclusion: 'cancelled' })
  })
  it('on a stale head closes only our own open check and creates nothing', async () => {
    const { api, fake } = setup(world())
    await api.reportProgress(CONFIG, REPO, 'check', progress(), delivery().value)
    fake.checkRuns.push({
      id: 50,
      name: CHECK_NAME,
      head_sha: HEAD,
      external_id: 'run_1',
      status: 'in_progress',
      app: { id: 999 },
    })
    fake.pulls = [pullPayload({ head: { ref: 'feature', sha: 'c'.repeat(40), repo: { id: 900 } } })]
    const receipt = await api.reportProgress(
      CONFIG,
      REPO,
      'check',
      progress({ phase: 'verifying' }),
      delivery({ remoteId: '1' }).value,
    )
    expect(receipt).toEqual({ status: 'stale' })
    expect(routes(fake)).toEqual([POST_CHECK, PATCH_CHECK])
    expect(fake.checkRuns[0]).toMatchObject({ status: 'completed', conclusion: 'cancelled' })
    expect(fake.checkRuns[1]).toMatchObject({ status: 'in_progress' })

    const fresh = setup(world())
    fresh.fake.pulls = [pullPayload({ state: 'closed' })]
    expect(
      await fresh.api.reportProgress(CONFIG, REPO, 'check', progress(), delivery().value),
    ).toEqual({ status: 'stale' })
    expect(fresh.fake.writes()).toEqual([])
  })

  it('does not create a check that would shadow a newer run on the same head', async () => {
    const { api, fake } = setup(world())
    fake.checkRuns.push({
      id: 60,
      name: CHECK_NAME,
      head_sha: HEAD,
      external_id: 'run_2',
      status: 'in_progress',
      started_at: '2026-12-13T00:05:00.000Z',
      app: { id: 1 },
    })
    expect(await api.reportProgress(CONFIG, REPO, 'check', progress(), delivery().value)).toEqual({
      status: 'stale',
    })
    expect(fake.writes()).toEqual([])
  })

  it.each<[string, Repository]>([
    ['disabled', { ...REPO, enabled: false }],
    ['not publishing', { ...REPO, publish: false }],
    ['checks off', { ...REPO, progressChecks: false }],
  ])('writes nothing when the repository is %s', async (_, repo) => {
    const { api, fake } = setup(world())
    expect(await api.reportProgress(CONFIG, repo, 'check', progress(), delivery().value)).toEqual({
      status: 'stale',
    })
    expect(fake.calls).toEqual([])
  })

  it('stops when consent or freshness is withdrawn just before writing', async () => {
    const { api, fake } = setup(world())
    const refused = delivery({ canWrite: async () => false })
    expect(await api.reportProgress(CONFIG, REPO, 'check', progress(), refused.value)).toEqual({
      status: 'stale',
    })
    const noIntent = delivery({ beforeCreate: async () => false })
    expect(await api.reportProgress(CONFIG, REPO, 'check', progress(), noIntent.value)).toEqual({
      status: 'stale',
    })
    expect(fake.writes()).toEqual([])
  })

  it('returns retry on a rate limit', async () => {
    const { api, fake } = setup(world())
    fake.fail(
      (c) => c.route === POST_CHECK,
      new HttpError(429, 'Too many', { 'retry-after': '30' }),
    )
    expect(await api.reportProgress(CONFIG, REPO, 'check', progress(), delivery().value)).toEqual({
      status: 'retry',
      createRefused: true,
      retryAfterMs: 30_000,
    })
  })
})

describe('reportProgress: live walkthrough comment', () => {
  it('creates one marked summary comment with a short banner and no user text', async () => {
    const { api, fake } = setup(world())
    const d = delivery()
    const receipt = await api.reportProgress(CONFIG, REPO, 'comment', progress(), d.value)
    expect(receipt).toEqual({ status: 'sent', remoteId: String(fake.issueComments[0].id) })
    expect(d.log).toEqual(['canWrite', 'beforeCreate'])
    const body = String(fake.issueComments[0].body)
    expect(body).toMatch(/^<!-- rook:summary:v1 -->/)
    expect(body).toContain('Investigating the changes · 2 of 5 files reviewed')
    expect(body).not.toMatch(/Add a thing|https?:/)
  })

  it('preserves earlier completed content, and final publication removes the banner', async () => {
    const { api, fake } = setup(world())
    await api.publish(CONFIG, REPO, review())
    const earlier = String(fake.issueComments[0].body)
    const live = await api.reportProgress(
      CONFIG,
      REPO,
      'comment',
      progress({ runId: 'run_2', createdAt: '2026-12-13T01:00:00.000Z' }),
      delivery().value,
    )
    expect(live.status).toBe('sent')
    expect(routes(fake)).toEqual([POST_COMMENT, PATCH_COMMENT])
    const body = String(fake.issueComments[0].body)
    expect(body).toContain('rook:progress:v1 run=run_2')
    expect(body).toContain(earlier.replace('<!-- rook:summary:v1 -->\n\n## Rook review\n\n', ''))

    await api.publish(CONFIG, REPO, review({ id: 'run_2' }))
    expect(fake.issueComments).toHaveLength(1)
    expect(String(fake.issueComments[0].body)).not.toContain('rook:progress')
    // A late update from the same run must not bring the banner back.
    const late = await api.reportProgress(
      CONFIG,
      REPO,
      'comment',
      progress({ runId: 'run_2', phase: 'publishing', createdAt: '2026-12-13T01:00:00.000Z' }),
      delivery({ remoteId: String(fake.issueComments[0].id) }).value,
    )
    expect(late).toEqual({ status: 'stale' })
    expect(fake.writes()).toHaveLength(3)
  })

  it('on failure or cancel restores the previous results exactly', async () => {
    const { api, fake } = setup(world())
    await api.publish(CONFIG, REPO, review())
    const earlier = String(fake.issueComments[0].body)
    const p = { runId: 'run_2', createdAt: '2026-12-13T01:00:00.000Z' }
    await api.reportProgress(CONFIG, REPO, 'comment', progress(p), delivery().value)
    const remoteId = String(fake.issueComments[0].id)
    const done = await api.reportProgress(
      CONFIG,
      REPO,
      'comment',
      progress({ ...p, phase: 'cancelled', outcome: 'cancelled' }),
      delivery({ remoteId }).value,
    )
    expect(done).toEqual({ status: 'sent', remoteId })
    expect(fake.issueComments[0].body).toBe(earlier)
    // Repeating the terminal update finds nothing of ours left: stale, no write.
    const again = await api.reportProgress(
      CONFIG,
      REPO,
      'comment',
      progress({ ...p, phase: 'cancelled', outcome: 'cancelled' }),
      delivery({ remoteId }).value,
    )
    expect(again).toEqual({ status: 'stale' })
    expect(fake.writes()).toHaveLength(3)
  })

  it('replaces a banner-only comment with a short stop note, idempotently', async () => {
    const { api, fake } = setup(world())
    await api.reportProgress(CONFIG, REPO, 'comment', progress(), delivery().value)
    const remoteId = String(fake.issueComments[0].id)
    const failed = progress({ phase: 'failed', outcome: 'failure' })
    expect(
      (await api.reportProgress(CONFIG, REPO, 'comment', failed, delivery({ remoteId }).value))
        .status,
    ).toBe('sent')
    const body = String(fake.issueComments[0].body)
    expect(body).toContain('Review failed')
    expect(body).not.toContain('Investigating')
    expect(
      (await api.reportProgress(CONFIG, REPO, 'comment', failed, delivery({ remoteId }).value))
        .status,
    ).toBe('sent')
    expect(fake.writes()).toHaveLength(2)
  })

  it('never creates a comment for a terminal state', async () => {
    const { api, fake } = setup(world())
    const receipt = await api.reportProgress(
      CONFIG,
      REPO,
      'comment',
      progress({ phase: 'completed', outcome: 'success' }),
      delivery().value,
    )
    expect(receipt).toEqual({ status: 'stale' })
    expect(fake.writes()).toEqual([])
  })

  it('leaves a newer run’s banner alone', async () => {
    const { api, fake } = setup(world())
    await api.reportProgress(
      CONFIG,
      REPO,
      'comment',
      progress({ runId: 'run_2', createdAt: '2026-12-13T02:00:00.000Z' }),
      delivery().value,
    )
    const older = await api.reportProgress(CONFIG, REPO, 'comment', progress(), delivery().value)
    expect(older).toEqual({ status: 'stale' })
    expect(String(fake.issueComments[0].body)).toContain('run=run_2')
    expect(fake.writes()).toHaveLength(1)
  })

  it('reconciles an ambiguous create; the final publisher then edits rather than duplicates', async () => {
    const { api, fake } = setup(world())
    fake.fail((c) => c.route === POST_COMMENT, new HttpError(0, 'socket hang up'), {
      afterApply: true,
    })
    const receipt = await api.reportProgress(CONFIG, REPO, 'comment', progress(), delivery().value)
    expect(receipt).toEqual({ status: 'sent', remoteId: String(fake.issueComments[0].id) })
    await api.publish(CONFIG, REPO, review())
    expect(fake.issueComments).toHaveLength(1)
    expect(routes(fake)).toEqual([POST_COMMENT, PATCH_COMMENT])
  })

  it('returns retry for a create that did not land, and never re-posts while reconciling', async () => {
    const { api, fake } = setup(world())
    fake.fail((c) => c.route === POST_COMMENT, new HttpError(504, 'Gateway timeout'))
    expect(await api.reportProgress(CONFIG, REPO, 'comment', progress(), delivery().value)).toEqual(
      { status: 'retry' },
    )
    const d = delivery({ reconcileOnly: true })
    expect(await api.reportProgress(CONFIG, REPO, 'comment', progress(), d.value)).toEqual({
      status: 'retry',
    })
    expect(fake.count(POST_COMMENT)).toBe(1)
    expect(d.log).toEqual([])
  })

  it('does not recreate a comment that was removed', async () => {
    const { api, fake } = setup(world())
    await api.reportProgress(CONFIG, REPO, 'comment', progress(), delivery().value)
    const remoteId = String(fake.issueComments[0].id)
    fake.issueComments = []
    expect(
      await api.reportProgress(
        CONFIG,
        REPO,
        'comment',
        progress({ phase: 'verifying' }),
        delivery({ remoteId }).value,
      ),
    ).toEqual({ status: 'stale' })
    expect(fake.count(POST_COMMENT)).toBe(1)
  })

  it('ignores marker look-alikes written by other users', async () => {
    const { api, fake } = setup(world())
    fake.issueComments = [{ id: 1, user: user('mallory'), body: '<!-- rook:summary:v1 -->\nhi' }]
    await api.reportProgress(CONFIG, REPO, 'comment', progress(), delivery().value)
    expect(routes(fake)).toEqual([POST_COMMENT])
    expect(fake.issueComments[0].body).toBe('<!-- rook:summary:v1 -->\nhi')
  })

  it.each([
    ['draft', pullPayload({ draft: true })],
    [
      'moved base',
      pullPayload({
        base: { ref: 'main', sha: 'c'.repeat(40), repo: { id: 900, archived: false } },
      }),
    ],
    ['fork', pullPayload({ head: { ref: 'feature', sha: HEAD, repo: { id: 901 } } })],
  ])('writes nothing for a %s target', async (_, live) => {
    const { api, fake } = setup(world())
    fake.pulls = [live]
    expect(await api.reportProgress(CONFIG, REPO, 'comment', progress(), delivery().value)).toEqual(
      { status: 'stale' },
    )
    expect(fake.writes()).toEqual([])
  })

  it('respects the comment preference and the reviewed PR flags', async () => {
    const { api, fake } = setup(world())
    expect(
      await api.reportProgress(
        CONFIG,
        { ...REPO, progressComment: false },
        'comment',
        progress(),
        delivery().value,
      ),
    ).toEqual({ status: 'stale' })
    const fork = progress()
    fork.pr = { ...fork.pr, fork: true }
    expect(await api.reportProgress(CONFIG, REPO, 'comment', fork, delivery().value)).toEqual({
      status: 'stale',
    })
    expect(fake.calls).toEqual([])
  })

  it('maps a definite permission refusal to unsupported', async () => {
    const { api, fake } = setup(world())
    fake.fail(
      (c) => c.route === POST_COMMENT,
      new HttpError(403, 'Resource not accessible by integration'),
    )
    expect(await api.reportProgress(CONFIG, REPO, 'comment', progress(), delivery().value)).toEqual(
      { status: 'unsupported' },
    )
  })

  it('serializes with final publication on the same lock', async () => {
    const { api, fake } = setup(world())
    await Promise.all([
      api.reportProgress(CONFIG, REPO, 'comment', progress(), delivery().value),
      api.publish(CONFIG, REPO, review()),
    ])
    expect(fake.issueComments).toHaveLength(1)
    expect(String(fake.issueComments[0].body)).not.toContain('rook:progress')
  })
  it('does not create another walkthrough while an earlier create is invisible and unresolved', async () => {
    const { api, fake } = setup(world())
    await expect(api.publish(CONFIG, REPO, review(), undefined, async () => false)).rejects.toThrow(
      /unconfirmed/,
    )
    expect(fake.writes()).toHaveLength(0)
    await api.reportProgress(CONFIG, REPO, 'comment', progress(), delivery().value)
    await api.publish(CONFIG, REPO, review(), undefined, async () => false)
    expect(fake.issueComments).toHaveLength(1)
    expect(routes(fake)).toContain(PATCH_COMMENT)
  })
})
