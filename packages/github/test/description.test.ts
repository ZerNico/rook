import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { updateDescription } from '../src/description'
import { HttpError } from '../src/errors'
import { setup, pullPayload, review, result, CONFIG, REPO } from './fake'

const sign = (text: string) =>
  createHmac('sha256', 'synthetic-test-signing-key').update(text).digest('hex')
const repo = { ...REPO, descriptionSummary: true }
const patch = 'PATCH /repos/{owner}/{repo}/pulls/{pull_number}'
const initial = 'Author text.\r\n\r\n- [x] Tested'
const generated = '## Summary by Rook\n\nLookup now returns an optional value.'

describe('Rook-owned description section', () => {
  it('preserves the author and later edits around exactly one signed section', () => {
    const first = updateDescription(initial, generated, 900, 5, sign)
    expect(first.startsWith(initial + '\r\n\r\n')).toBe(true)
    expect(updateDescription(first, generated, 900, 5, sign)).toBe(first)
    const edited = `New introduction\n${first}\n\nHuman follow-up`
    const next = updateDescription(edited, 'Updated summary.', 900, 5, sign)
    expect(next.startsWith(`New introduction\n${initial}`)).toBe(true)
    expect(next.endsWith('\n\nHuman follow-up')).toBe(true)
    expect(next).not.toContain('optional value')
    expect(next.match(/<!-- rook:description:v1/g)).toHaveLength(1)
    expect(next).toContain('Updated summary.')
  })
  it('rejects forged, duplicate, malformed and edited sections without losing text', () => {
    const first = updateDescription('', generated, 900, 5, sign)
    for (const text of [
      first + first,
      first.slice(0, -10),
      first.replace('Lookup', 'My edit'),
      `<!-- rook:description:v1 ${'a'.repeat(64)} -->\nAuthor text\n<!-- /rook:description:v1 -->`,
    ]) {
      expect(() => updateDescription(text, 'next', 900, 5, sign)).toThrow(/markers/)
    }
    expect(() => updateDescription(first, 'next', 900, 6, sign)).toThrow(/markers/)
    expect(() => updateDescription(first, 'next', 901, 5, sign)).toThrow(/markers/)
    expect(() => updateDescription('x'.repeat(65_535), 'next', 900, 5, sign)).toThrow(/room/)
  })
})

describe('description publication', () => {
  it('honors operator suppression over YAML without losing the walkthrough', async () => {
    const { api, fake } = setup()
    const r = review({ result: result({ summaryPlacement: 'description' }) })
    await api.publish(CONFIG, { ...REPO, summaryDisabled: true }, r, sign)
    expect(fake.count(patch)).toBe(0)
    expect(fake.issueComments[0].body).toContain('Walkthrough')
    expect(fake.issueComments[0].body).not.toContain('Changes the lookup helper.')
  })
  it('never promotes repository YAML to write permission', async () => {
    const { api, fake } = setup()
    const r = review({ result: result({ summaryPlacement: 'description' }) })
    expect(api.publication(r).description).toBeUndefined()
    await api.publish(CONFIG, REPO, r, sign)
    expect(fake.count(patch)).toBe(0)
    expect(fake.issueComments[0].body).toContain('Changes the lookup helper.')
  })
  it.each(['off', 'walkthrough'] as const)(
    'respects %s even with permission',
    async (summaryPlacement) => {
      const { api, fake } = setup()
      const r = review({ result: result({ summaryPlacement }) })
      const plan = api.publication(r, true)
      expect(plan.description).toBeUndefined()
      expect(plan.body.includes('Changes the lookup helper.')).toBe(
        summaryPlacement === 'walkthrough',
      )
      await api.publish(CONFIG, repo, r, sign)
      expect(fake.count(patch)).toBe(0)
      expect(fake.issueComments[0].body).toContain('Walkthrough')
    },
  )
  it('writes only the approved section, leaves a walkthrough comment, and updates in place', async () => {
    const { api, fake } = setup()
    fake.pulls = [pullPayload({ body: initial })]
    const r = review({ preview: true })
    const off = { ...repo, publish: false, enabled: false }
    const plan = api.publication(r, true)
    expect(plan.description).toContain('Changes the lookup helper.')
    expect(plan.body).not.toContain('Changes the lookup helper.')
    expect(plan.body).toContain('Walkthrough')
    const approval = { plan, onWrite: () => {}, signDescription: sign }
    await expect(
      api.publishOnce(CONFIG, off, r, { ...approval, plan: api.publication(r) }),
    ).rejects.toThrow(/preview/)
    expect(fake.writes()).toHaveLength(0)
    await api.publishOnce(CONFIG, off, r, approval)
    expect(fake.pulls[0].body).toContain(initial)
    expect(fake.pulls[0].body).toContain(plan.description!)
    expect(fake.writes()[0].headers).not.toHaveProperty('if-match')
    expect(fake.issueComments).toHaveLength(1)
    await api.publishOnce(CONFIG, off, r, approval)
    expect(fake.count(patch)).toBe(1)
    await api.publish(
      CONFIG,
      repo,
      review({ result: result({ summary: 'A different behavior.' }) }),
      sign,
    )
    expect(fake.count(patch)).toBe(2)
    expect(fake.pulls[0].body).toContain(initial)
    expect(fake.pulls[0].body).toContain('A different behavior.')
    expect(fake.pulls[0].body).not.toContain('Changes the lookup helper.')
    const body = fake.pulls[0].body
    await api.publish(CONFIG, REPO, review(), sign)
    expect(fake.pulls[0].body).toBe(body)
  })
  it('stops before writing if the author edits during preflight', async () => {
    const { api, fake } = setup()
    fake.pulls = [pullPayload({ body: initial })]
    fake.fail(
      (c) => {
        if (c.route.includes('issues/{issue_number}/comments')) {
          fake.pulls[0].body = 'Changed by author'
        }
        return false
      },
      new HttpError(500, 'unused'),
    )
    await expect(api.publish(CONFIG, repo, review(), sign)).rejects.toThrow(/description changed/)
    expect(fake.writes()).toHaveLength(0)
  })
  it('reconciles an unacknowledged edit without repeating the write', async () => {
    const { api, fake } = setup()
    fake.pulls = [pullPayload({ body: null })]
    fake.fail((c) => c.route === patch, new HttpError(0, 'disconnected'), { afterApply: true })
    await api.publish(CONFIG, repo, review(), sign)
    expect(fake.count(patch)).toBe(1)
    expect(fake.issueComments).toHaveLength(1)
  })
})
