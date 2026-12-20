import { describe, expect, it } from 'vitest'
import { HttpError } from '../src/errors'
import { fingerprint, publication } from '../src/render'
import {
  BOT,
  CONFIG,
  DIFF,
  FakeGitHub,
  HEAD,
  PATCH,
  REPO,
  finding,
  gapResult,
  pr,
  pullPayload,
  result,
  review,
  setup,
  user,
  rejection,
} from './fake'

const POST_COMMENT = 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments'
const PATCH_COMMENT = 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}'
const POST_REVIEW = 'POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews'

function world() {
  const fake = new FakeGitHub()
  fake.files = [{ filename: 'src/a.ts', patch: PATCH }]
  return fake
}

const withFinding = () => review({ result: result({ findings: [finding()] }) })

describe('publish: first publication', () => {
  it('writes the summary then one batched COMMENT review pinned to the reviewed SHA', async () => {
    const { api, fake } = setup(world())
    await api.publish(CONFIG, REPO, withFinding())

    expect(fake.writes().map((c) => c.route)).toEqual([POST_COMMENT, POST_REVIEW])
    const [summary, posted] = fake.writes()
    expect(String(summary.params.body)).toMatch(/^<!-- rook:summary:v1 -->/)
    expect(posted.params).toMatchObject({ commit_id: HEAD, event: 'COMMENT', pull_number: 5 })
    expect(posted.params.comments).toEqual([
      {
        path: 'src/a.ts',
        line: 2,
        side: 'RIGHT',
        body: expect.stringContaining('Lookup returns null'),
      },
    ])
    expect(String(posted.params.body)).toMatch(/^<!-- rook:review:v1 run=run_1 sha=a{40} -->/)
    // never an approval or change request
    expect(JSON.stringify(fake.writes())).not.toMatch(/APPROVE|REQUEST_CHANGES/)
  })

  it('posts the same content the preview showed when GitHub and local diffs agree', async () => {
    const { api, fake } = setup(world())
    const r = withFinding()
    await api.publish(CONFIG, REPO, r)
    const preview = publication(r)
    expect(fake.issueComments[0].body).toBe(preview.body.trimEnd())
    expect(fake.reviewComments[0].body).toBe(preview.comments[0].body)
  })

  it('posts only a summary (no empty review) for a clean result', async () => {
    const { api, fake } = setup(world())
    await api.publish(CONFIG, REPO, review())
    expect(fake.writes().map((c) => c.route)).toEqual([POST_COMMENT])
    expect(fake.issueComments[0].body).toContain('No issues found')
  })
})

describe('publish: idempotence and reconciliation', () => {
  it('a repeated publish makes no writes', async () => {
    const { api, fake } = setup(world())
    await api.publish(CONFIG, REPO, withFinding())
    const before = fake.writes().length
    await api.publish(CONFIG, REPO, withFinding())
    await api.publish(CONFIG, REPO, withFinding())
    expect(fake.writes()).toHaveLength(before)
    expect(fake.issueComments).toHaveLength(1)
    expect(fake.reviews).toHaveLength(1)
  })

  it('survives a restart: a new process (new instance) reconciles from GitHub alone', async () => {
    const fake = world()
    await setup(fake).api.publish(CONFIG, REPO, withFinding())
    const before = fake.writes().length
    await setup(fake).api.publish(CONFIG, REPO, withFinding())
    expect(fake.writes()).toHaveLength(before)
  })

  it('updates the existing summary in place instead of adding another', async () => {
    const { api, fake } = setup(world())
    await api.publish(CONFIG, REPO, review())
    await api.publish(CONFIG, REPO, review({ result: result({ summary: 'Updated summary.' }) }))
    expect(fake.writes().map((c) => c.route)).toEqual([POST_COMMENT, PATCH_COMMENT])
    expect(fake.issueComments).toHaveLength(1)
    expect(fake.issueComments[0].body).toContain('Updated summary.')
  })

  it('refreshes one bot-owned walkthrough on a later head without editing the author body or declaring old issues resolved', async () => {
    const { api, fake } = setup(world())
    await api.publish(CONFIG, REPO, review())
    const id = fake.issueComments[0].id
    const head = 'd'.repeat(40)
    fake.pulls = [
      pullPayload({
        head: { ref: 'feature', sha: head, repo: { id: 900 } },
        body: 'Author description',
      }),
    ]
    const updated = review({
      id: 'run_2',
      pr: pr({ headSha: head }),
      result: result({
        summary: 'Adds a fallback.',
        walkthrough: [
          { path: 'src/b.ts', description: 'Display a badge.' },
          { path: 'src/a.ts', description: 'Use the new fallback.' },
        ],
        followUp: {
          head: HEAD,
          previousId: 'run_1',
          changedFiles: 1,
          impactedFiles: 0,
          reusedFiles: 1,
          findings: [{ path: 'src/a.ts', title: 'Prior issue', line: 2, status: 'unconfirmed' }],
        },
      }),
    })
    await api.publish(CONFIG, REPO, updated)
    await api.publish(CONFIG, REPO, updated)
    expect(fake.writes().map((c) => c.route)).toEqual([POST_COMMENT, PATCH_COMMENT])
    expect(fake.issueComments).toHaveLength(1)
    expect(fake.issueComments[0].id).toBe(id)
    const body = String(fake.issueComments[0].body)
    expect(body).toContain('Adds a fallback')
    expect(body).toContain('Display a badge')
    expect(body).toContain('Use the new fallback')
    expect(body).toContain('1 not confirmed resolved')
    expect(body).not.toContain('No issues found')
    expect(body).not.toContain('Return null on a miss')
    expect(body).toContain('ddddddd')
    expect(fake.pulls[0].body).toBe('Author description')
  })

  it('does not repeat a finding that an earlier run already posted (a new run, same issue)', async () => {
    const { api, fake } = setup(world())
    await api.publish(CONFIG, REPO, withFinding())
    await api.publish(
      CONFIG,
      REPO,
      review({ id: 'run_2', result: result({ findings: [finding()] }) }),
    )
    expect(fake.reviews).toHaveLength(1)
    expect(fake.reviewComments).toHaveLength(1)
  })

  it('reuses an identical pre-upgrade thread and its original receipt, not a different scenario', async () => {
    const { api, fake } = setup(world())
    const legacy = fingerprint('src/a.ts', finding().title, '  return table.get(k) ?? null')
    const body = publication(withFinding()).comments[0].body.replace(/fp=[a-f0-9]+/, `fp=${legacy}`)
    fake.reviewComments = [{ id: 4, user: user(BOT, 'Bot'), body }]
    const receipt = await api.publish(CONFIG, REPO, withFinding())
    expect(receipt!.inline[0].fingerprint).toBe(legacy)
    expect(fake.reviewComments).toHaveLength(1)
    await api.publish(
      CONFIG,
      REPO,
      review({
        id: 'run_2',
        result: result({ findings: [finding({ failureScenario: 'Expired user' })] }),
      }),
    )
    expect(fake.reviewComments).toHaveLength(2)
  })

  it('recognizes a legacy thread with a previously repeated failure scenario', async () => {
    const { api, fake } = setup(world())
    const repeated = 'A missing user causes a crash.'
    const item = finding({ explanation: repeated, failureScenario: repeated, evidence: [] })
    const legacy = fingerprint(item.path, item.title, '  return table.get(k) ?? null')
    const body = `**Major** · ${item.title}\n\n${repeated}\n\n**Failure scenario:** ${repeated}\n\n<!-- rook:finding:v1 fp=${legacy} -->`
    fake.reviewComments = [{ id: 4, user: user(BOT, 'Bot'), body }]
    const row = review({ result: result({ findings: [item] }) })
    expect(publication(row).comments[0].body).not.toContain('Failure scenario:')
    const receipt = await api.publish(CONFIG, REPO, row)
    expect(receipt!.inline[0].fingerprint).toBe(legacy)
    expect(fake.reviewComments).toHaveLength(1)
  })

  it('posts the surviving sibling on a later push instead of mistaking it for the old owner', async () => {
    const { api, fake } = setup(world())
    const sibling = finding({
      failureScenario: 'An expired cache entry.',
      explanation: 'Returns stale data.',
    })
    await api.publish(CONFIG, REPO, review({ result: result({ findings: [finding(), sibling] }) }))
    expect(fake.reviewComments).toHaveLength(1)
    expect(fake.issueComments[0].body).toContain(sibling.explanation)
    const next = review({ id: 'run_2', result: result({ findings: [sibling] }) })
    const receipt = await api.publish(CONFIG, REPO, next)
    expect(fake.reviewComments).toHaveLength(2)
    expect(fake.reviewComments[1].body).toContain(sibling.explanation)
    expect(fake.reviewComments[1].body).toContain(receipt!.inline[0].fingerprint)
    await api.publish(CONFIG, REPO, review({ ...next, id: 'run_3' }))
    expect(fake.reviewComments).toHaveLength(2)
  })

  it('posts only the new findings from a later run', async () => {
    const { api, fake } = setup(world())
    await api.publish(CONFIG, REPO, withFinding())
    await api.publish(
      CONFIG,
      REPO,
      review({
        id: 'run_2',
        result: result({ findings: [finding(), finding({ line: 4, title: 'Second problem' })] }),
      }),
    )
    expect(fake.reviews).toHaveLength(2)
    expect(fake.reviewComments).toHaveLength(2)
    expect(fake.writes().at(-1)!.params.comments).toHaveLength(1)
  })

  it('does not post the same run twice even when finding markers are gone', async () => {
    const fake = world()
    fake.reviews = [
      { id: 1, user: user(BOT, 'Bot'), body: `<!-- rook:review:v1 run=run_1 sha=${HEAD} -->\nold` },
    ]
    const { api } = setup(fake)
    await api.publish(CONFIG, REPO, withFinding())
    expect(fake.writes().map((c) => c.route)).toEqual([POST_COMMENT])
  })

  it('ignores markers planted by other people or other apps', async () => {
    const fake = world()
    const preview = publication(withFinding())
    fake.issueComments = [
      { id: 1, user: user('mallory'), body: '<!-- rook:summary:v1 -->\nfake summary' },
      { id: 2, user: user('evil-app[bot]', 'Bot'), body: '<!-- rook:summary:v1 -->\nfake summary' },
    ]
    fake.reviews = [
      { id: 3, user: user('mallory'), body: `<!-- rook:review:v1 run=run_1 sha=${HEAD} -->` },
    ]
    fake.reviewComments = [{ id: 4, user: user('mallory'), body: preview.comments[0].body }]
    const { api } = setup(fake)
    await api.publish(CONFIG, REPO, withFinding())
    expect(fake.writes().map((c) => c.route)).toEqual([POST_COMMENT, POST_REVIEW])
    expect(fake.issueComments.slice(0, 2).map((c) => c.body)).toEqual([
      '<!-- rook:summary:v1 -->\nfake summary',
      '<!-- rook:summary:v1 -->\nfake summary',
    ])
  })

  it('refuses to guess between duplicate summaries and writes nothing at all', async () => {
    const fake = world()
    fake.issueComments = [
      { id: 1, user: user(BOT, 'Bot'), body: '<!-- rook:summary:v1 -->\none' },
      { id: 2, user: user(BOT, 'Bot'), body: '<!-- rook:summary:v1 -->\ntwo' },
    ]
    const { api } = setup(fake)
    await expect(api.publish(CONFIG, REPO, withFinding())).rejects.toMatchObject({
      code: 'ambiguous',
    })
    expect(fake.writes()).toHaveLength(0)
  })

  it('serializes concurrent publishes of the same pull request', async () => {
    const { api, fake } = setup(world())
    await Promise.all([
      api.publish(CONFIG, REPO, withFinding()),
      api.publish(CONFIG, REPO, withFinding()),
    ])
    expect(fake.issueComments).toHaveLength(1)
    expect(fake.reviews).toHaveLength(1)
  })
})

describe('publish: lost responses', () => {
  it('a summary created but never acknowledged is found, not duplicated', async () => {
    const fake = world()
    fake.fail((c) => c.route === POST_COMMENT, new HttpError(0, 'socket hang up'), {
      afterApply: true,
    })
    const { api } = setup(fake)
    await api.publish(CONFIG, REPO, withFinding())
    expect(fake.issueComments).toHaveLength(1)
    expect(fake.calls.filter((c) => c.route === POST_COMMENT)).toHaveLength(1)
    expect(fake.reviews).toHaveLength(1)
  })

  it('a review posted but never acknowledged is found, not duplicated', async () => {
    const fake = world()
    fake.fail((c) => c.route === POST_REVIEW, new HttpError(504, 'gateway timeout'), {
      afterApply: true,
    })
    const { api } = setup(fake)
    await api.publish(CONFIG, REPO, withFinding())
    expect(fake.reviews).toHaveLength(1)
    expect(fake.reviewComments).toHaveLength(1)
    expect(fake.calls.filter((c) => c.route === POST_REVIEW)).toHaveLength(1)
  })

  it('a summary update that was applied but not acknowledged is accepted', async () => {
    const fake = world()
    const { api } = setup(fake)
    await api.publish(CONFIG, REPO, review())
    fake.fail((c) => c.route === PATCH_COMMENT, new HttpError(500, 'oops'), { afterApply: true })
    await api.publish(CONFIG, REPO, review({ result: result({ summary: 'Changed.' }) }))
    expect(fake.calls.filter((c) => c.route === PATCH_COMMENT)).toHaveLength(1)
  })

  it('a write that did not land is reported and never retried blindly', async () => {
    const fake = world()
    fake.fail((c) => c.route === POST_COMMENT, new HttpError(502, 'bad gateway'), { times: 1 })
    const { api } = setup(fake)
    await expect(api.publish(CONFIG, REPO, withFinding())).rejects.toMatchObject({
      code: 'write_failed',
    })
    expect(fake.calls.filter((c) => c.route === POST_COMMENT)).toHaveLength(1)
    expect(fake.reviews).toHaveLength(0)
    // a later publish starts by reconciling and then succeeds
    await api.publish(CONFIG, REPO, withFinding())
    expect(fake.issueComments).toHaveLength(1)
  })

  it('if the outcome cannot be checked it is marked ambiguous for the operator', async () => {
    const fake = world()
    fake.fail((c) => c.route === POST_COMMENT, new HttpError(0, 'reset'), { afterApply: true })
    fake.fail(
      (c) =>
        c.route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments' &&
        fake.issueComments.length > 0,
      new HttpError(500, 'down'),
      { times: 9 },
    )
    const { api } = setup(fake)
    await expect(api.publish(CONFIG, REPO, withFinding())).rejects.toMatchObject({
      code: 'ambiguous',
    })
    expect(fake.calls.filter((c) => c.route === POST_COMMENT)).toHaveLength(1)
  })

  it('a definite rejection is surfaced as is and not retried', async () => {
    const fake = world()
    fake.fail((c) => c.route === POST_REVIEW, new HttpError(422, 'Unprocessable'), { times: 3 })
    const { api } = setup(fake)
    await expect(api.publish(CONFIG, REPO, withFinding())).rejects.toMatchObject({ status: 422 })
    expect(fake.calls.filter((c) => c.route === POST_REVIEW)).toHaveLength(1)
  })
})

describe('publish: rejects stale, ineligible and preview', () => {
  async function rejected(fake: FakeGitHub, r = withFinding(), repo = REPO) {
    const { api } = setup(fake)
    const error = await rejection(api.publish(CONFIG, repo, r))
    expect(fake.writes()).toHaveLength(0)
    return error
  }

  it('rejects a head that moved since the review', async () => {
    const fake = world()
    fake.pulls = [pullPayload({ head: { ref: 'feature', sha: 'c'.repeat(40), repo: { id: 900 } } })]
    expect((await rejected(fake)).code).toBe('stale')
  })

  it('does not publish under a stale policy when the target tip advances', async () => {
    const fake = world()
    fake.pulls = [pullPayload({ base: { ref: 'main', sha: 'd'.repeat(40), repo: { id: 900 } } })]
    expect((await rejected(fake)).code).toBe('stale')
  })

  it('rejects a changed target branch', async () => {
    const fake = world()
    fake.pulls = [pullPayload({ base: { ref: 'release', sha: 'b'.repeat(40), repo: { id: 900 } } })]
    expect((await rejected(fake)).code).toBe('stale')
  })

  it.each([
    ['closed', { state: 'closed' }],
    ['draft', { draft: true }],
    ['fork', { head: { ref: 'f', sha: HEAD, repo: { id: 4242 } } }],
    ['deleted fork', { head: { ref: 'f', sha: HEAD, repo: null } }],
    ['archived', { base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: 900, archived: true } } }],
  ])('rejects a %s pull request live', async (_name, patch) => {
    const fake = world()
    fake.pulls = [pullPayload(patch)]
    expect((await rejected(fake)).code).toBe('ineligible')
  })

  it('rejects when the repository identity changed', async () => {
    const fake = world()
    fake.pulls = [pullPayload({ base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: 12_345 } } })]
    expect((await rejected(fake)).code).toBe('stale')
  })

  it.each([
    [
      'a preview review',
      review({ preview: true, result: result({ findings: [finding()] }) }),
      REPO,
    ],
    ['posting disabled', withFinding(), { ...REPO, publish: false }],
    ['automation disabled', withFinding(), { ...REPO, enabled: false }],
    [
      'an incomplete result',
      review({ result: result({ complete: false, findings: [finding()] }) }),
      REPO,
    ],
    [
      'a result with an unfinished group despite a complete flag',
      review({
        result: result({
          complete: true,
          coverage: {
            groupsCompleted: 1,
            groupsPlanned: 2,
            filesCompleted: 1,
            filesPlanned: 1,
            changedLines: 5,
            reviewedLines: 5,
            contextRetries: 1,
            contextWindowTokens: 32_768,
          },
        }),
      }),
      REPO,
    ],
    ['a running review', review({ phase: 'investigating' }), REPO],
    ['a failed review', review({ phase: 'failed' }), REPO],
    ['a review without a result', review({ result: undefined }), REPO],
    ['a fork pull request', review({ pr: pr({ fork: true }) }), REPO],
    ['a draft pull request', review({ pr: pr({ draft: true }) }), REPO],
    ['a different repository', review({ repo: 'acme/other' }), REPO],
  ])('refuses %s without touching GitHub', async (_name, r, repo) => {
    const { api, fake } = setup(world())
    await expect(api.publish(CONFIG, repo, r)).rejects.toMatchObject({ code: 'ineligible' })
    expect(fake.calls).toHaveLength(0)
  })

  it('rejects malformed identifiers before any request', async () => {
    const { api, fake } = setup(world())
    await expect(
      api.publish(CONFIG, REPO, review({ pr: pr({ headSha: 'HEAD' }) })),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(
      api.publish(CONFIG, { ...REPO, fullName: 'acme/../x' }, review()),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(fake.calls).toHaveLength(0)
  })
})

describe('publish: diff validation and failing closed', () => {
  it("validates anchors against GitHub's patch, not the review's own diff", async () => {
    const fake = world()
    fake.files = [{ filename: 'src/a.ts', patch: '@@ -1 +1 @@\n-old\n+new' }] // line 2 is not in GitHub's diff
    const { api } = setup(fake)
    await api.publish(CONFIG, REPO, withFinding())
    expect(fake.writes().map((c) => c.route)).toEqual([POST_COMMENT])
    expect(fake.issueComments[0].body).toContain('1 finding not posted inline')
  })

  it('moves findings in files GitHub gives no patch for (too large / binary) into the summary', async () => {
    const fake = world()
    fake.files = [{ filename: 'src/a.ts' }]
    const { api } = setup(fake)
    await api.publish(CONFIG, REPO, withFinding())
    expect(fake.writes().map((c) => c.route)).toEqual([POST_COMMENT])
  })

  it('writes nothing when a list is too long to read completely', async () => {
    const fake = world()
    fake.issueComments = Array.from({ length: 150 }, (_, i) => ({
      id: i + 1,
      user: user('someone'),
      body: 'hi',
    }))
    const { api } = setup(fake, { client: { writeSpacingMs: 0, perPage: 2, retryBaseMs: 1 } })
    await expect(api.publish(CONFIG, REPO, withFinding())).rejects.toMatchObject({
      code: 'pagination_limit',
    })
    expect(fake.writes()).toHaveLength(0)
  })

  it('writes nothing when the quota is nearly exhausted', async () => {
    const fake = world()
    fake.remaining = 3
    const { api } = setup(fake)
    await expect(api.publish(CONFIG, REPO, withFinding())).rejects.toMatchObject({
      code: 'rate_limited',
    })
    expect(fake.writes()).toHaveLength(0)
  })

  it('sanitizes everything it posts', async () => {
    const fake = world()
    const { api } = setup(fake)
    const evil = finding({
      title: '@everyone <script>x</script>',
      explanation: '![b](https://evil.example/x.png) @alice',
      suggestion: '```suggestion\nx\n```',
    })
    await api.publish(
      CONFIG,
      REPO,
      review({ result: result({ summary: '@org/team', findings: [evil] }), diff: DIFF }),
    )
    const posted = [...fake.issueComments, ...fake.reviewComments]
      .map((c) => String(c.body))
      .join('\n')
    expect(posted).toContain('@\u200borg/team')
    expect(posted).not.toMatch(/@(?!\u200b)[a-z]/i)
    expect(posted).not.toContain('<script>')
    expect(posted).not.toMatch(/(?<!\\)\]\(/)
    // the suggestion text sits inside a longer plain-text fence, so GitHub cannot treat it as a native suggestion
    expect(posted).toContain('````text\n```suggestion')
    expect(posted.replaceAll(/(`{3,})text\n[\s\S]*?\n\1/g, '')).not.toMatch(/^`{3,}suggestion/m)
  })
})

describe('publish: an unfinished review with a gap', () => {
  it('posts an automatic review that names its gap, with its verified finding inline', async () => {
    const { api, fake } = setup(world())
    const r = review({ result: gapResult() })
    await api.publish(CONFIG, REPO, r)
    expect(fake.writes().map((c) => c.route)).toEqual([POST_COMMENT, POST_REVIEW])
    expect(fake.issueComments[0].body).toBe(publication(r).body.trimEnd())
    expect(fake.issueComments[0].body).toContain('**Not reviewed**')
  })

  it('refuses an automatic review whose gap is too large to post', async () => {
    const { api, fake } = setup(world())
    const thin = gapResult({ findings: [] })
    await expect(api.publish(CONFIG, REPO, review({ result: thin }))).rejects.toMatchObject({
      code: 'ineligible',
    })
    expect(fake.writes()).toHaveLength(0)
  })

  it('keeps a more severe sibling visible when a continuation reuses an existing thread', async () => {
    const { api, fake } = setup(world())
    await api.publish(CONFIG, REPO, review({ result: gapResult() }))
    const critical = finding({
      severity: 'critical',
      failureScenario: 'With an expired cache entry.',
      explanation: 'Deletes the cached account.',
    })
    const finished = review({ id: 'run_2', result: result({ findings: [finding(), critical] }) })
    await api.publish(CONFIG, REPO, finished)
    expect(fake.reviewComments).toHaveLength(1)
    expect(fake.issueComments[0].body).toContain(critical.explanation)
    expect(fake.issueComments[0].body).toContain(critical.failureScenario)
    expect(fake.issueComments[0].body).toBe(api.publication(finished).body.trimEnd())
    const writes = fake.writes().length
    await api.publish(CONFIG, REPO, finished)
    expect(fake.writes()).toHaveLength(writes)
  })

  it('replaces a partial post with the finished review, never a second summary', async () => {
    const { api, fake } = setup(world())
    await api.publish(CONFIG, REPO, review({ result: gapResult() }))
    expect(fake.issueComments[0].body).toContain('**Partial review.**')
    const finished = review({
      id: 'run_2',
      preview: true,
      result: result({ findings: [finding()] }),
    })
    await api.publishOnce(CONFIG, { ...REPO, enabled: false, publish: false }, finished, {
      plan: api.publication(finished),
      onWrite: () => undefined,
    })
    expect(fake.writes().map((c) => c.route)).toEqual([POST_COMMENT, POST_REVIEW, PATCH_COMMENT])
    expect(fake.issueComments).toHaveLength(1)
    expect(fake.issueComments[0].body).toBe(api.publication(finished).body.trimEnd())
    expect(fake.issueComments[0].body).not.toContain('Partial review')
    // The finding posted inline with the gap is not posted twice.
    expect(fake.reviewComments).toHaveLength(1)
  })

  it('keeps one-time manual publication for complete reviews only', async () => {
    const { api, fake } = setup(world())
    const saved = review({ preview: true, result: gapResult() })
    await expect(
      api.publishOnce(CONFIG, { ...REPO, enabled: false, publish: false }, saved, {
        plan: api.publication(saved),
        onWrite: () => undefined,
      }),
    ).rejects.toMatchObject({ code: 'ineligible' })
    expect(fake.writes()).toHaveLength(0)
  })
})

describe('one-time confirmed publication', () => {
  const off = { ...REPO, enabled: false, publish: false }
  const saved = { ...withFinding(), preview: true }
  it('uses the pinned plan, without enabling automatic posting or publishing duplicates', async () => {
    const { api, fake } = setup(world())
    const plan = api.publication(saved)
    let writes = 0
    const approval = {
      plan,
      onWrite: () => {
        writes++
      },
    }
    await expect(api.publish(CONFIG, off, saved)).rejects.toMatchObject({ code: 'ineligible' })
    await api.publishOnce(CONFIG, off, saved, approval)
    await api.publishOnce(CONFIG, off, saved, approval)
    expect(writes).toBe(2)
    expect(fake.writes().map((c) => c.route)).toEqual([POST_COMMENT, POST_REVIEW])
    expect(fake.writes()[1].params).toMatchObject({ event: 'COMMENT', commit_id: HEAD })
    expect(fake.issueComments[0].body).toBe(plan.body.trimEnd())
    expect(fake.reviewComments[0].body).toBe(plan.comments[0].body)
    expect(off).toMatchObject({ enabled: false, publish: false })
    expect(saved.preview).toBe(true)
  })
  it.each(['head', 'base', 'closed', 'fork', 'draft', 'patch', 'body'])(
    'refuses a stale or unsafe %s before writing',
    async (mode) => {
      const { api, fake } = setup(world())
      const plan = api.publication(saved)
      if (mode === 'head') {
        fake.pulls = [pullPayload({ head: { sha: 'c'.repeat(40), repo: { id: 900 } } })]
      }
      if (mode === 'base') {
        fake.pulls = [
          pullPayload({ base: { ref: 'main', sha: 'd'.repeat(40), repo: { id: 900 } } }),
        ]
      }
      if (mode === 'closed') {
        fake.pulls = [pullPayload({ state: 'closed' })]
      }
      if (mode === 'fork') {
        fake.pulls = [pullPayload({ head: { sha: HEAD, repo: { id: 123 } } })]
      }
      if (mode === 'draft') {
        fake.pulls = [pullPayload({ draft: true })]
      }
      if (mode === 'patch') {
        fake.files = []
      }
      if (mode === 'body') {
        plan.body = 'tampered'
      }
      let wrote = false
      await expect(
        api.publishOnce(CONFIG, off, saved, {
          plan,
          onWrite: () => {
            wrote = true
          },
        }),
      ).rejects.toThrow()
      expect(wrote).toBe(false)
      expect(fake.writes()).toHaveLength(0)
    },
  )
  it.each([POST_COMMENT, POST_REVIEW])(
    'distinguishes a refused first write from a partial publish: %s',
    async (route) => {
      const { api, fake } = setup(world())
      fake.fail((c) => c.route === route, new HttpError(403, 'Forbidden'))
      let possible = false
      await expect(
        api.publishOnce(CONFIG, off, saved, {
          plan: api.publication(saved),
          onWrite: () => {
            possible = true
          },
        }),
      ).rejects.toThrow()
      expect(possible).toBe(route === POST_REVIEW)
    },
  )
})

describe('publish: committable suggestions', () => {
  const MULTI =
    '@@ -1,2 +1,4 @@\n const a = 1\n+const b = a\n+const c = b\n+const d = c\n export {}'
  const suggested = (diffLines = MULTI) =>
    review({
      diff: `diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n${diffLines}\n`,
      result: result({
        findings: [
          finding({
            path: 'src/b.ts',
            line: 3,
            replacement: { before: ['const b = a', 'const c = b'], after: ['const c = a'] },
          }),
        ],
      }),
    })

  it('posts a multi-line range on the right side with the literal block', async () => {
    const fake = new FakeGitHub()
    fake.files = [{ filename: 'src/b.ts', patch: MULTI }]
    const { api } = setup(fake)
    await api.publish(CONFIG, REPO, suggested())
    const posted = fake.writes().find((c) => c.route === POST_REVIEW)
    expect(posted?.params.comments).toEqual([
      expect.objectContaining({
        path: 'src/b.ts',
        line: 3,
        side: 'RIGHT',
        start_line: 2,
        start_side: 'RIGHT',
        body: expect.stringContaining('```suggestion\nconst c = a\n```'),
      }),
    ])
  })

  it('posts plain text when GitHub’s patch no longer has the exact lines', async () => {
    const fake = new FakeGitHub()
    fake.files = [{ filename: 'src/b.ts', patch: MULTI.replace('+const b = a', '+const b = a2') }]
    const { api } = setup(fake)
    await api.publish(CONFIG, REPO, suggested())
    const [comment] = fake.reviewComments
    expect(String(comment.body)).not.toContain('```suggestion')
    expect(String(comment.body)).toContain('Suggested fix (not applied)')
    const posted = fake.writes().find((c) => c.route === POST_REVIEW)
    expect(JSON.stringify(posted?.params.comments)).not.toContain('start_line')
  })

  it('refuses a confirmed one-time plan when the suggestion would change, before any write', async () => {
    const fake = new FakeGitHub()
    fake.files = [{ filename: 'src/b.ts', patch: MULTI.replace('+const b = a', '+const b = a2') }]
    const { api } = setup(fake)
    const target = { ...suggested(), preview: true }
    const plan = publication(target)
    expect(plan.comments[0].startLine).toBe(2)
    const error = await rejection(
      api.publishOnce(CONFIG, { ...REPO, enabled: false, publish: false }, target, {
        plan,
        onWrite: () => undefined,
      }),
    )
    expect(error.code).toBe('stale')
    expect(fake.writes()).toEqual([])
  })
})

describe('publish: receipt', () => {
  it('names each inline finding and its fingerprint, including ones posted before', async () => {
    const { api, fake } = setup(world())
    const first = await api.publish(CONFIG, REPO, withFinding())
    expect(first).toEqual({
      inline: [
        {
          path: 'src/a.ts',
          line: 2,
          title: 'Lookup returns null on a miss',
          fingerprint: expect.stringMatching(/^[0-9a-f]{24}$/),
        },
      ],
    })
    // A later run with the same finding posts nothing new but still reports the thread.
    const again = await api.publish(CONFIG, REPO, { ...withFinding(), id: 'run_2' })
    expect(again).toEqual(first)
    expect(fake.reviewComments).toHaveLength(1)
  })
})
