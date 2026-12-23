// Webhook wake-ups, App manifest registration, repository defaults and check permission notes.
// Everything is synthetic: no GitHub, no model, no network beyond the local test server.
import { Effect, Schema } from 'effect'
import { createHmac } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Repository as RepositorySchema, Snapshot } from '@rook/core/schemas'
import {
  Client,
  FAKE_KEY,
  newState,
  removeDir,
  repo,
  startTest,
  tempDir,
  testConfig,
} from './testing'
import type { FakeState } from './testing'

const PUBLIC = 'https://rook.example.test'
const HOOK = `${PUBLIC}/api/github/webhook`

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

const fresh = () => {
  const dir = tempDir()
  cleanups.push(() => removeDir(dir))
  return dir
}

const launch = async (
  dir: string,
  state: FakeState,
  env: Record<string, string> = {},
  logs: Array<string> = [],
) => {
  const running = await startTest(testConfig(dir, { ROOK_ORIGINS: PUBLIC, ...env }), state, {
    log: (_level, message) => {
      logs.push(message)
    },
  })
  let stopped = false
  const stop = async () => {
    if (!stopped) {
      stopped = true
      await running.stop()
    }
  }
  cleanups.push(stop)
  return Object.assign(running, { stop })
}

const signIn = async (dir: string, url: string) => {
  const client = new Client(url)
  const token = readFileSync(join(dir, 'setup-token'), 'utf8').trim()
  const setup = await client.post('/api/setup', {
    token,
    username: 'operator',
    password: 'correct horse battery',
  })
  expect(setup.status).toBe(200)
  return client
}

/** Signed in, connected, with one provider. Repositories are not synced yet. */
const connected = async (state = newState(), env: Record<string, string> = {}) => {
  const dir = fresh()
  const logs: Array<string> = []
  const running = await launch(dir, state, env, logs)
  const client = await signIn(dir, running.url)
  expect((await client.post('/api/github', { appId: '12345', privateKey: FAKE_KEY })).status).toBe(
    200,
  )
  expect(
    (
      await client.post('/api/providers', {
        name: 'Local',
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'synthetic',
      })
    ).status,
  ).toBe(200)
  return { dir, running, client, state, logs }
}

const enableHook = async (client: Client, state: FakeState) => {
  const enabled = await client.post('/api/host/webhook', {}, { origin: PUBLIC })
  expect(enabled.status).toBe(200)
  expect(enabled.json).toEqual({ url: HOOK })
  const secret = state.webhookConfigs.at(-1)?.secret ?? ''
  expect(secret).toMatch(/^[0-9a-f]{64}$/)
  return secret
}

let deliveryCounter = 0
const deliver = async (
  base: string,
  secret: string,
  event: string,
  payload: unknown,
  options: { delivery?: string; headers?: Record<string, string>; signature?: string } = {},
) => {
  const body = JSON.stringify(payload)
  const response = await fetch(`${base}/api/github/webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': options.delivery ?? `delivery-${++deliveryCounter}`,
      'x-hub-signature-256':
        options.signature ?? `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      ...options.headers,
    },
    body,
  })
  return { status: response.status, text: await response.text() }
}

const repositories = (value: unknown) =>
  new Map(Schema.decodeUnknownSync(Schema.Array(RepositorySchema))(value).map((r) => [r.id, r]))

const pushTo = (id: number) => ({ action: 'synchronize', repository: { id } })

describe('repository defaults', () => {
  it('start as manual with the summary in the description and validate exact payloads', async () => {
    const { client } = await connected()
    expect((await client.get('/api/repository-defaults')).json).toEqual({
      mode: 'manual',
      summary: 'description',
    })
    for (const body of [
      { mode: 'automatic', summary: 'comment' },
      { mode: 'private' },
      { mode: 'private', summary: 'comment', enabled: true },
    ]) {
      expect((await client.req('PUT', '/api/repository-defaults', body)).status).toBe(400)
    }
    const crossOrigin = await client.req(
      'PUT',
      '/api/repository-defaults',
      { mode: 'private', summary: 'comment' },
      { origin: 'https://elsewhere.example.test' },
    )
    expect(crossOrigin.status).toBe(403)
    expect(
      (
        await new Client(client.base).req('PUT', '/api/repository-defaults', {
          mode: 'private',
          summary: 'comment',
        })
      ).status,
    ).toBe(401)
  })

  it('apply only on first discovery and survive a restart', async () => {
    const state = newState()
    const { client, running, dir } = await connected(state)
    expect((await client.post('/api/host/sync')).status).toBe(200)
    const saved = await client.req('PUT', '/api/repository-defaults', {
      mode: 'publish',
      summary: 'disabled',
    })
    expect(saved.json).toEqual({ mode: 'publish', summary: 'disabled' })
    // Existing repositories keep their settings on resync.
    const before = Date.now()
    state.hostRepos = [
      repo,
      { ...repo, id: '102', fullName: 'example/gadgets' },
      { ...repo, id: '103', fullName: 'example/sprockets' },
    ]
    const byId = repositories((await client.post('/api/host/sync')).json)
    expect(byId.get('101')).toMatchObject({
      enabled: false,
      publish: false,
      descriptionSummary: true,
    })
    expect(byId.get('101')?.summaryDisabled).toBeUndefined()
    const added = byId.get('103')
    expect(added).toMatchObject({ enabled: true, publish: true, summaryDisabled: true })
    expect(added?.descriptionSummary).toBeUndefined()
    expect(Date.parse(added?.automaticSince ?? '')).toBeGreaterThanOrEqual(before - 1000)

    await running.stop()
    const again = await launch(dir, state)
    const login = new Client(again.url)
    expect(
      (await login.post('/api/login', { username: 'operator', password: 'correct horse battery' }))
        .status,
    ).toBe(200)
    expect((await login.get('/api/repository-defaults')).json).toEqual({
      mode: 'publish',
      summary: 'disabled',
    })
    await login.req('PUT', '/api/repository-defaults', { mode: 'private', summary: 'comment' })
    state.hostRepos = [...state.hostRepos, { ...repo, id: '104', fullName: 'example/cogs' }]
    const later = repositories((await login.post('/api/host/sync')).json)
    expect(later.get('103')).toMatchObject({ enabled: true, publish: true, summaryDisabled: true })
    expect(later.get('104')).toMatchObject({ enabled: true, publish: false })
    expect(later.get('104')?.descriptionSummary).toBeUndefined()
    expect(later.get('104')?.summaryDisabled).toBeUndefined()
  })

  it('skip pull requests opened before discovery on an automatic default', async () => {
    const state = newState()
    const { client, running } = await connected(state)
    await client.req('PUT', '/api/repository-defaults', { mode: 'private', summary: 'comment' })
    state.pulls = [
      { ...state.pulls[0], number: 1, createdAt: '2020-01-01T00:00:00.000Z' },
      { ...state.pulls[0], number: 2, createdAt: '2099-01-01T00:00:00.000Z' },
    ]
    await client.post('/api/host/sync')
    await Effect.runPromise(running.rook.pollOnce)
    const snapshot = Schema.decodeUnknownSync(Snapshot)((await client.get('/api/snapshot')).json)
    const numbers = snapshot.reviews.map((r) => r.pr.number).sort((a, b) => a - b)
    // Both synthetic repositories list the same pull requests; only the new one is reviewed.
    expect(numbers).toEqual([2, 2])
  })
})

describe('instant updates setup', () => {
  it('refuses an origin GitHub cannot reach and plain HTTP', async () => {
    const { client, state } = await connected(newState(), {
      ROOK_ORIGINS: `${PUBLIC},https://localhost:8443`,
    })
    const plain = await client.post('/api/host/webhook', {})
    expect(plain.status).toBe(400)
    expect(plain.json.error).toMatch(/HTTPS/)
    const loopback = await client.post(
      '/api/host/webhook',
      {},
      { origin: 'https://localhost:8443' },
    )
    expect(loopback.status).toBe(400)
    expect(loopback.json.error).toMatch(/can’t reach https:\/\/localhost:8443/)
    expect(state.webhookConfigs).toHaveLength(0)
    expect((await client.get('/api/status')).json.host.webhook).toBeUndefined()
  })

  it('stores the secret sealed, never returns or logs it, and verifies deliveries after a restart', async () => {
    const state = newState()
    const { client, running, dir, logs } = await connected(state)
    await client.post('/api/host/sync')
    const secret = await enableHook(client, state)
    const status = await client.get('/api/status')
    expect(status.json.host.webhook).toEqual({ url: HOOK })
    const everything = [
      JSON.stringify(status.json),
      JSON.stringify((await client.get('/api/snapshot')).json),
      logs.join('\n'),
      ...readdirSync(dir)
        .filter((file) => file.startsWith('rook.sqlite'))
        .map((file) => readFileSync(join(dir, file)).toString('latin1')),
    ].join('\n')
    expect(everything).not.toContain(secret)

    const ping = await deliver(running.url, secret, 'ping', { zen: 'synthetic' })
    expect(ping.status).toBe(202)
    const after = (await client.get('/api/status')).json.host.webhook
    expect(Date.parse(after.lastDeliveryAt)).not.toBeNaN()

    await running.stop()
    const again = await launch(dir, state)
    expect((await deliver(again.url, secret, 'ping', {})).status).toBe(202)
    // Rotating replaces the secret: the old one stops working.
    const login = new Client(again.url)
    await login.post('/api/login', { username: 'operator', password: 'correct horse battery' })
    const rotated = await enableHook(login, state)
    expect(rotated).not.toBe(secret)
    expect((await deliver(again.url, secret, 'ping', {})).status).toBe(401)
    expect((await deliver(again.url, rotated, 'ping', {})).status).toBe(202)
    expect((await login.get('/api/status')).json.host.webhook.lastDeliveryAt).toBeTruthy()
  })

  it('drops the webhook when another App is connected', async () => {
    const state = newState()
    const { client, running } = await connected(state)
    const secret = await enableHook(client, state)
    expect((await client.post('/api/github', { appId: '999', privateKey: FAKE_KEY })).status).toBe(
      200,
    )
    expect((await client.get('/api/status')).json.host.webhook).toBeUndefined()
    expect((await deliver(running.url, secret, 'ping', {})).status).toBe(401)
  })
})

const live = async (env: Record<string, string> = {}) => {
  const env_ = await connected(newState(), env)
  await env_.client.post('/api/host/sync')
  await env_.client.patch('/api/repositories/101', { enabled: true, publish: false })
  const secret = await enableHook(env_.client, env_.state)
  const settle = () => env_.running.rook.settleWakes()
  return { ...env_, secret, settle }
}

describe('webhook deliveries', () => {
  it('rejects missing, invalid and oversized deliveries without detail', async () => {
    const { running, secret, state, settle } = await live()
    const unsigned = await fetch(`${running.url}/api/github/webhook`, {
      method: 'POST',
      headers: { 'x-github-event': 'ping', 'x-github-delivery': 'x' },
      body: '{}',
    })
    expect(unsigned.status).toBe(401)
    expect(await unsigned.text()).toBe('')
    const wrong = await deliver(running.url, 'not-the-secret', 'pull_request', pushTo(101))
    expect(wrong).toEqual({ status: 401, text: '' })
    const forged = await deliver(running.url, secret, 'pull_request', pushTo(101), {
      signature: `sha256=${'0'.repeat(64)}`,
    })
    expect(forged.status).toBe(401)
    const noEvent = await deliver(running.url, secret, '', pushTo(101))
    expect(noEvent.status).toBe(400)
    const big = JSON.stringify({ padding: 'x'.repeat(1024 * 1024 + 10) })
    const oversized = await fetch(`${running.url}/api/github/webhook`, {
      method: 'POST',
      headers: {
        'x-github-event': 'ping',
        'x-github-delivery': 'big',
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(big).digest('hex')}`,
      },
      body: big,
    })
    expect(oversized.status).toBe(413)
    await settle()
    expect(state.pollCalls).toEqual([])
  })

  it('wakes exactly one poll for a known enabled repository and ignores the rest', async () => {
    const { running, secret, state, settle } = await live()
    const first = await deliver(running.url, secret, 'pull_request', pushTo(101), {
      delivery: 'same',
    })
    expect(first.status).toBe(202)
    await settle()
    expect(state.pollCalls).toEqual(['101'])
    // A replayed delivery is acknowledged and ignored.
    expect(
      (await deliver(running.url, secret, 'pull_request', pushTo(101), { delivery: 'same' }))
        .status,
    ).toBe(202)
    // Disabled, unknown and unrelated events.
    expect((await deliver(running.url, secret, 'pull_request', pushTo(102))).status).toBe(202)
    expect((await deliver(running.url, secret, 'pull_request', pushTo(999))).status).toBe(202)
    expect((await deliver(running.url, secret, 'push', pushTo(101))).status).toBe(202)
    expect(
      (
        await deliver(running.url, secret, 'pull_request', {
          action: 'assigned',
          repository: { id: 101 },
        })
      ).status,
    ).toBe(202)
    await settle()
    expect(state.pollCalls).toEqual(['101'])
    // A comment on a pull request is a command candidate: look again.
    await deliver(running.url, secret, 'issue_comment', {
      action: 'created',
      issue: { pull_request: {} },
      repository: { id: 101 },
    })
    await settle()
    expect(state.pollCalls).toEqual(['101', '101'])
    // Scheduled polling carries on as before.
    await Effect.runPromise(running.rook.pollOnce)
    expect(state.pollCalls).toEqual(['101', '101', '101'])
  })

  it('coalesces a burst into one more poll after the running one', async () => {
    const { running, secret, state, settle } = await live()
    let release: (() => void) | undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    state.pullsImpl = async () => {
      if (state.pollCalls.length === 1) {
        await held
      }
    }
    await deliver(running.url, secret, 'pull_request', pushTo(101))
    await deliver(running.url, secret, 'pull_request', pushTo(101))
    await deliver(running.url, secret, 'issue_comment', {
      action: 'created',
      issue: { pull_request: {} },
      repository: { id: 101 },
    })
    // The scheduled poll does not pile on while a wake-up is looking at the repository.
    await Effect.runPromise(running.rook.pollOnce)
    release?.()
    await settle()
    expect(state.pollCalls).toEqual(['101', '101'])
  })

  it('syncs on installation changes', async () => {
    const { running, secret, state, settle } = await live()
    const before = state.repositoryCalls
    await deliver(running.url, secret, 'installation_repositories', { action: 'added' })
    await settle()
    expect(state.repositoryCalls).toBe(before + 1)
  })

  it('is the only route exempt from session and origin checks', async () => {
    const { running, secret } = await live()
    const stranger = new Client(running.url)
    expect(
      (
        await deliver(
          running.url,
          secret,
          'ping',
          {},
          {
            headers: { origin: 'https://attacker.example.test' },
          },
        )
      ).status,
    ).toBe(202)
    for (const path of ['/api/github/sync', '/api/host/webhook', '/api/github/registration']) {
      expect((await stranger.post(path, {})).status).toBe(401)
    }
    // Neighbouring paths and other methods are ordinary unknown API routes.
    expect((await stranger.post('/api/github/webhook/extra', {})).status).toBe(404)
    expect((await stranger.get('/api/github/webhook')).status).toBe(404)
  })

  it('works behind a trusted proxy without a proxy identity, and nothing else does', async () => {
    const proxy = {
      ROOK_AUTH_MODE: 'trusted-proxy',
      ROOK_TRUSTED_PROXIES: '127.0.0.1/32',
      ROOK_AUTH_USER_HEADER: 'Remote-User',
      ROOK_AUTH_ALLOWED_USERS: 'operator',
    }
    const state = newState()
    const running = await launch(fresh(), state, proxy)
    const operator = new Client(running.url, { 'remote-user': 'operator' })
    expect(
      (await operator.post('/api/github', { appId: '12345', privateKey: FAKE_KEY })).status,
    ).toBe(200)
    const secret = await enableHook(operator, state)
    expect((await deliver(running.url, secret, 'ping', {})).status).toBe(202)
    expect((await deliver(running.url, 'wrong-secret', 'ping', {})).status).toBe(401)
    expect((await new Client(running.url).post('/api/github/sync', {})).status).toBe(401)

    // GitHub may also reach Rook directly. Only the webhook accepts a peer that isn't the proxy.
    const direct = newState()
    const elsewhere = await launch(fresh(), direct, {
      ...proxy,
      ROOK_TRUSTED_PROXIES: '172.30.0.5/32',
    })
    await Effect.runPromise(
      elsewhere.rook.connectHost({
        provider: 'github',
        origin: 'https://github.com',
        account: '12345',
        credential: FAKE_KEY,
      }),
    )
    await Effect.runPromise(elsewhere.rook.enableWebhook(PUBLIC))
    const directSecret = direct.webhookConfigs[0]?.secret ?? ''
    expect((await deliver(elsewhere.url, directSecret, 'ping', {})).status).toBe(202)
    const spoofed = new Client(elsewhere.url, { 'remote-user': 'operator' })
    expect((await spoofed.get('/api/status')).status).toBe(403)
    expect((await spoofed.post('/api/github/sync', {})).status).toBe(403)
  })
})

describe('GitHub App manifest registration', () => {
  it('binds a one-time state to the session and stores the App like a manual connection', async () => {
    const state = newState()
    const dir = fresh()
    const running = await launch(dir, state)
    const client = await signIn(dir, running.url)
    const started = await client.post(
      '/api/github/registration',
      { posting: true },
      { origin: PUBLIC },
    )
    expect(started.status).toBe(200)
    const action = new URL(started.json.url)
    expect(action.origin + action.pathname).toBe('https://github.com/settings/apps/new')
    const stateParam = action.searchParams.get('state') ?? ''
    expect(stateParam.length).toBeGreaterThan(20)
    expect(started.json.webhook).toBe(true)
    const manifest = JSON.parse(started.json.manifest)
    expect(manifest).toMatchObject({
      url: 'https://github.com',
      redirect_url: `${PUBLIC}/repositories`,
      public: false,
      hook_attributes: { url: HOOK, active: true },
      default_events: ['pull_request', 'issue_comment', 'pull_request_review_comment'],
      default_permissions: { pull_requests: 'write', checks: 'write', contents: 'write' },
    })

    const hookSecret = 'synthetic-manifest-hook-secret'
    state.registrations.set('code-1', {
      appId: '4242',
      slug: 'rook-made',
      webhookSecret: hookSecret,
    })
    state.appSlug = 'rook-made'
    const wrong = await client.post('/api/github/registration/complete', {
      code: 'code-1',
      state: 'not-the-state',
    })
    expect(wrong.status).toBe(400)
    // An unknown state is rejected before GitHub is contacted.
    expect(state.registrations.has('code-1')).toBe(true)
    const done = await client.post('/api/github/registration/complete', {
      code: 'code-1',
      state: stateParam,
    })
    expect(done.json).toEqual({ slug: 'rook-made' })
    const status = (await client.get('/api/status')).json
    expect(status.host).toMatchObject({
      account: '4242',
      slug: 'rook-made',
      webhook: { url: HOOK },
    })
    expect(JSON.stringify(status)).not.toContain(hookSecret)
    expect((await deliver(running.url, hookSecret, 'ping', {})).status).toBe(202)
    // States work once.
    state.registrations.set('code-2', { appId: '4243', slug: 'rook-again' })
    const replay = await client.post('/api/github/registration/complete', {
      code: 'code-2',
      state: stateParam,
    })
    expect(replay.status).toBe(400)
    expect(
      (
        await new Client(running.url).post('/api/github/registration/complete', {
          code: 'code-2',
          state: stateParam,
        })
      ).status,
    ).toBe(401)
  })

  it('creates organization Apps under the organization and returns to the wizard', async () => {
    const dir = fresh()
    const running = await launch(dir, newState())
    const client = await signIn(dir, running.url)
    const started = await client.post(
      '/api/github/registration',
      { posting: false, owner: 'acme-labs', returnTo: 'welcome' },
      { origin: PUBLIC },
    )
    expect(started.status).toBe(200)
    const action = new URL(started.json.url)
    expect(action.origin + action.pathname).toBe(
      'https://github.com/organizations/acme-labs/settings/apps/new',
    )
    expect(action.searchParams.get('state')?.length).toBeGreaterThan(20)
    const manifest = JSON.parse(started.json.manifest)
    expect(manifest.redirect_url).toBe(`${PUBLIC}/welcome`)
    expect(manifest.default_permissions).toEqual({
      metadata: 'read',
      contents: 'read',
      pull_requests: 'read',
      issues: 'read',
    })
  })

  it('refuses an owner that is not a bare GitHub login', async () => {
    const dir = fresh()
    const running = await launch(dir, newState())
    const client = await signIn(dir, running.url)
    for (const owner of [
      'https://github.com/acme',
      'acme/../../settings',
      'evil.example.test',
      '-acme',
      'a'.repeat(40),
      '',
      'acme labs',
    ]) {
      const refused = await client.post('/api/github/registration', { posting: true, owner })
      expect(refused.status, owner).toBe(400)
    }
    for (const returnTo of ['https://evil.example.test', '/reviews', 'settings']) {
      const refused = await client.post('/api/github/registration', { posting: true, returnTo })
      expect(refused.status, returnTo).toBe(400)
    }
    const unknown = await client.post('/api/github/registration', {
      posting: true,
      redirectUrl: 'https://evil.example.test',
    })
    expect(unknown.status).toBe(400)
  })

  it('leaves webhooks out when GitHub cannot reach this address', async () => {
    const dir = fresh()
    const running = await launch(dir, newState())
    const client = await signIn(dir, running.url)
    const started = await client.post('/api/github/registration', { posting: false })
    expect(started.json.webhook).toBe(false)
    const manifest = JSON.parse(started.json.manifest)
    expect(manifest.hook_attributes).toBeUndefined()
    expect(manifest.default_events).toBeUndefined()
    expect(manifest.redirect_url).toBe(`${running.url}/repositories`)
    expect(manifest.default_permissions).toEqual({
      metadata: 'read',
      contents: 'read',
      pull_requests: 'read',
    })
  })
})

describe('status check permission', () => {
  it('reports a refused check until a later check is sent or the App changes', async () => {
    const state = newState()
    const { client, running } = await connected(state)
    await client.post('/api/host/sync')
    await client.patch('/api/repositories/101', { enabled: true, publish: true })
    const driver = running.rook.deps.engines.hosts[0]
    let answer: 'unsupported' | 'sent' = 'unsupported'
    driver.reportProgress = async (_config, _repo, channel) =>
      channel === 'check' && answer === 'unsupported'
        ? { status: 'unsupported' }
        : { status: 'sent', remoteId: channel === 'check' ? '43' : '61' }
    await Effect.runPromise(running.rook.pollOnce)
    await Effect.runPromise(running.rook.flushProgress(0))
    const denied = (await client.get('/api/status')).json.host
    expect(denied.checksDenied).toBe(true)
    // The comment channel still works.
    answer = 'sent'
    state.pulls = [{ ...state.pulls[0], headSha: 'f'.repeat(40) }]
    await Effect.runPromise(running.rook.pollOnce)
    await Effect.runPromise(running.rook.flushProgress(1))
    expect((await client.get('/api/status')).json.host.checksDenied).toBeUndefined()

    answer = 'unsupported'
    state.pulls = [{ ...state.pulls[0], headSha: 'e'.repeat(40) }]
    await Effect.runPromise(running.rook.pollOnce)
    await Effect.runPromise(running.rook.flushProgress(2))
    expect((await client.get('/api/status')).json.host.checksDenied).toBe(true)
    // New credentials clear it.
    await client.post('/api/github', { appId: '12345', privateKey: FAKE_KEY })
    expect((await client.get('/api/status')).json.host.checksDenied).toBeUndefined()
  })
  it('clears a refused check once the host reports the permission, without another review', async () => {
    const state = newState()
    const { client, running } = await connected(state)
    await client.post('/api/host/sync')
    await client.patch('/api/repositories/101', { enabled: true, publish: true })
    const driver = running.rook.deps.engines.hosts[0]
    const connect = driver.connect
    let asked = 0
    let granted = false
    driver.connect = async (config, fresh) => {
      // Only the page's recheck asks GitHub fresh here. Polling reads the memoized App.
      asked += fresh ? 1 : 0
      return { ...(await connect(config, fresh)), checks: fresh ? granted : false }
    }
    driver.reportProgress = async (_config, _repo, channel) =>
      channel === 'check' ? { status: 'unsupported' } : { status: 'sent', remoteId: '61' }
    await Effect.runPromise(running.rook.pollOnce)
    await Effect.runPromise(running.rook.flushProgress(0))

    // Still refused: the warning stays, and GitHub is asked at most once a minute.
    expect((await client.get('/api/status')).json.host.checksDenied).toBe(true)
    await vi.waitFor(() => expect(asked).toBe(1))
    granted = true
    expect((await client.get('/api/status')).json.host.checksDenied).toBe(true)
    expect(asked).toBe(1)

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 })
    try {
      await client.get('/api/status')
      await vi.waitFor(() => expect(asked).toBe(2))
    } finally {
      vi.useRealTimers()
    }
    await vi.waitFor(async () =>
      expect((await client.get('/api/status')).json.host.checksDenied).toBeUndefined(),
    )
  })
})
