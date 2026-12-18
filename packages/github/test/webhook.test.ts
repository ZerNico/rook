import { createHmac } from 'node:crypto'
import { Octokit } from '@octokit/core'
import { describe, expect, it } from 'vitest'
import { appManifest, verifyWebhook } from '../src/webhook'
import { CONFIG, FAKE_KEY, SLUG, rejection, setup } from './fake'

// Synthetic secret and payloads only.
const SECRET = 'synthetic-webhook-secret-0123456789'

const signed = (event: string, payload: unknown, secret = SECRET, delivery = 'd-1') => {
  const body = new TextEncoder().encode(JSON.stringify(payload))
  return {
    body,
    headers: {
      'x-github-event': event,
      'x-github-delivery': delivery,
      'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
    },
  }
}

const wake = (event: string, payload: unknown) => {
  const verdict = verifyWebhook(signed(event, payload), SECRET)
  return verdict.status === 'accepted' ? verdict.wake : verdict
}

describe('verifyWebhook', () => {
  it('accepts a correctly signed delivery and wakes only the named repository', () => {
    const verdict = verifyWebhook(
      signed('pull_request', { action: 'synchronize', repository: { id: 900 } }),
      SECRET,
    )
    expect(verdict).toEqual({
      status: 'accepted',
      deliveryId: 'd-1',
      event: 'pull_request',
      wake: { kind: 'repository', repositoryId: '900' },
    })
  })

  it('rejects missing, malformed, wrong-key and tampered signatures before parsing', () => {
    const good = signed('pull_request', { action: 'opened', repository: { id: 900 } })
    const { 'x-hub-signature-256': _signature, ...unsigned } = good.headers
    expect(verifyWebhook({ ...good, headers: unsigned }, SECRET).status).toBe('unauthorized')
    expect(
      verifyWebhook(
        { ...good, headers: { ...good.headers, 'x-hub-signature-256': 'sha1=00' } },
        SECRET,
      ).status,
    ).toBe('unauthorized')
    expect(verifyWebhook(good, 'another-secret-value').status).toBe('unauthorized')
    const tampered = { ...good, body: new TextEncoder().encode('{"action":"opened"}') }
    expect(verifyWebhook(tampered, SECRET).status).toBe('unauthorized')
    expect(verifyWebhook(good, '').status).toBe('unauthorized')
  })

  it('requires the event and delivery headers on a signed request', () => {
    const good = signed('pull_request', {})
    const { 'x-github-delivery': _delivery, ...rest } = good.headers
    expect(verifyWebhook({ ...good, headers: rest }, SECRET).status).toBe('malformed')
  })

  it('maps events to wake-ups and ignores everything else', () => {
    const repo = { kind: 'repository', repositoryId: '900' }
    for (const action of [
      'opened',
      'reopened',
      'ready_for_review',
      'closed',
      'labeled',
      'unlabeled',
    ]) {
      expect(wake('pull_request', { action, repository: { id: 900 } })).toEqual(repo)
    }
    expect(
      wake('pull_request', { action: 'edited', changes: { base: {} }, repository: { id: 900 } }),
    ).toEqual(repo)
    expect(
      wake('pull_request', { action: 'edited', changes: { title: {} }, repository: { id: 900 } }),
    ).toEqual({ kind: 'ignore' })
    expect(wake('pull_request', { action: 'assigned', repository: { id: 900 } })).toEqual({
      kind: 'ignore',
    })
    expect(
      wake('issue_comment', {
        action: 'created',
        issue: { pull_request: {} },
        repository: { id: 900 },
      }),
    ).toEqual(repo)
    expect(
      wake('issue_comment', { action: 'created', issue: {}, repository: { id: 900 } }),
    ).toEqual({ kind: 'ignore' })
    expect(
      wake('issue_comment', {
        action: 'deleted',
        issue: { pull_request: {} },
        repository: { id: 900 },
      }),
    ).toEqual({ kind: 'ignore' })
    expect(wake('installation', { action: 'created' })).toEqual({ kind: 'sync' })
    expect(wake('installation_repositories', { action: 'added' })).toEqual({ kind: 'sync' })
    expect(wake('ping', { zen: 'Keep it logically awesome.' })).toEqual({ kind: 'ping' })
    expect(wake('push', { repository: { id: 900 } })).toEqual({ kind: 'ignore' })
    expect(wake('pull_request', { action: 'opened', repository: { id: '900' } })).toEqual({
      kind: 'ignore',
    })
  })
})

describe('configureWebhook', () => {
  it('sends the hook configuration with App authentication', async () => {
    const { api, fake } = setup()
    const secret = 'a'.repeat(64)
    await api.configureWebhook(CONFIG, {
      url: 'https://rook.example.test/api/github/webhook',
      secret,
    })
    const call = fake.calls.find((c) => c.route === 'PATCH /app/hook/config')
    expect(call?.scope).toEqual({ kind: 'app' })
    expect(call?.params).toEqual({
      data: {
        url: 'https://rook.example.test/api/github/webhook',
        content_type: 'json',
        secret,
        insecure_ssl: '0',
      },
    })
  })

  it('keeps the API address when Octokit builds the request', async () => {
    // A top-level `url` parameter would replace the request address. Use the
    // real Octokit request builder to check the route and body survive.
    const seen: Array<{ url: string; body: unknown }> = []
    const kit = new Octokit({
      request: {
        fetch: async (url: string, init: { body?: string }) => {
          seen.push({ url, body: init.body ? JSON.parse(init.body) : undefined })
          return new Response('{}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      },
    })
    await kit.request('PATCH /app/hook/config', {
      data: { url: 'https://rook.example.test/api/github/webhook', content_type: 'json' },
    })
    expect(seen).toEqual([
      {
        url: 'https://api.github.com/app/hook/config',
        body: { url: 'https://rook.example.test/api/github/webhook', content_type: 'json' },
      },
    ])
  })

  it('refuses plain HTTP and malformed secrets without contacting GitHub', async () => {
    const { api, fake } = setup()
    await expect(
      api.configureWebhook(CONFIG, {
        url: 'http://rook.example.test/hook',
        secret: 'a'.repeat(64),
      }),
    ).rejects.toThrow(/HTTPS/)
    await expect(
      api.configureWebhook(CONFIG, { url: 'https://rook.example.test/hook', secret: 'short' }),
    ).rejects.toThrow(/secret/)
    expect(fake.calls).toHaveLength(0)
  })
})

describe('completeRegistration', () => {
  it('exchanges a manifest code once for the App credentials', async () => {
    const { api, fake } = setup()
    fake.manifests.set('code123', {
      id: 4242,
      slug: SLUG,
      pem: `${FAKE_KEY}\n`,
      webhook_secret: 'synthetic-hook-secret-value',
      client_secret: 'synthetic-client-secret',
    })
    const result = await api.completeRegistration('code123')
    expect(result).toEqual({
      connection: { appId: '4242', privateKey: FAKE_KEY },
      slug: SLUG,
      webhookSecret: 'synthetic-hook-secret-value',
    })
    expect(JSON.stringify(result)).not.toContain('client-secret')
    expect(fake.calls[0]).toMatchObject({
      route: 'POST /app-manifests/{code}/conversions',
      params: { code: 'code123' },
    })
    await expect(api.completeRegistration('code123')).rejects.toThrow()
  })

  it('rejects malformed codes and answers', async () => {
    const { api, fake } = setup()
    expect((await rejection(api.completeRegistration('../app'))).code).toBe('invalid_input')
    fake.manifests.set('bad', { id: 1, slug: '../x', pem: FAKE_KEY })
    expect((await rejection(api.completeRegistration('bad'))).code).toBe('invalid_response')
    expect(fake.calls).toHaveLength(1)
  })
})

describe('appManifest', () => {
  it('asks for posting and events only when they are wanted and reachable', () => {
    const base = {
      redirectUrl: 'https://rook.example.test/repositories',
      name: 'Rook test',
    }
    expect(appManifest({ ...base, posting: false })).toEqual({
      name: 'Rook test',
      url: 'https://github.com',
      redirect_url: 'https://rook.example.test/repositories',
      public: false,
      default_permissions: { metadata: 'read', contents: 'read', pull_requests: 'read' },
    })
    expect(
      appManifest({
        ...base,
        posting: true,
        hookUrl: 'https://rook.example.test/api/github/webhook',
      }),
    ).toMatchObject({
      default_permissions: { pull_requests: 'write', checks: 'write', issues: 'read' },
      hook_attributes: { url: 'https://rook.example.test/api/github/webhook', active: true },
      default_events: ['pull_request', 'issue_comment', 'pull_request_review_comment'],
    })
  })
})
