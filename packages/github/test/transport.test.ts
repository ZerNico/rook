import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GitHubClient } from '../src/client'
import { HttpError, NotSentError } from '../src/errors'
import { octokitTransport } from '../src/transport'
import type { Transport } from '../src/transport'

// The real Octokit adapter, pointed at a loopback server that imitates the few GitHub
// endpoints involved. The RSA key is generated for this run and never leaves the process.
// Nothing here can reach github.com.

interface Seen {
  method: string
  url: string
  authorization: string | undefined
  ifNoneMatch: string | undefined
  body: string
}

const INSTALLATION_TOKEN = 'ghs_loopbackOnlyToken'
const RESOLVE_TOKEN = 'ghs_loopbackResolveToken'
async function listen(target: Server): Promise<number> {
  await new Promise<void>((resolve) => {
    target.listen(0, '127.0.0.1', resolve)
  })
  const address = target.address()
  if (address === null || typeof address === 'string') {
    throw new Error('expected a TCP address')
  }
  return address.port
}

async function rejectionOf(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof HttpError) {
      return error
    }
    throw error
  }
  throw new Error('expected the promise to reject')
}

let server: Server
let baseUrl: string
let seen: Array<Seen> = []
let transport: Transport
let privateKey: string

function reply(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

function handle(req: IncomingMessage, res: ServerResponse, body: string) {
  const url = req.url ?? ''
  seen.push({
    method: req.method ?? '',
    url,
    authorization: req.headers.authorization,
    ifNoneMatch: req.headers['if-none-match'],
    body,
  })
  if (req.method === 'GET' && url === '/app') {
    const etag = '"app-v1"'
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag })
      res.end()
      return
    }
    reply(
      res,
      200,
      { id: 1, slug: 'rook-loopback', permissions: { metadata: 'read' } },
      {
        etag,
        'x-ratelimit-remaining': '4999',
        'x-ratelimit-reset': '1999999999',
      },
    )
  } else if (req.method === 'GET' && /^\/app\/installations\/7[78]$/.test(url)) {
    reply(res, 200, {
      id: Number(url.slice(-2)),
      permissions: {
        metadata: 'read',
        contents: url.endsWith('78') ? 'write' : 'read',
        pull_requests: 'write',
        members: 'read',
      },
    })
  } else if (req.method === 'POST' && /^\/app\/installations\/7[78]\/access_tokens$/.test(url)) {
    const writes = body.includes('"contents":"write"')
    reply(res, 201, {
      token: writes ? RESOLVE_TOKEN : INSTALLATION_TOKEN,
      expires_at: '2999-01-01T00:00:00Z',
    })
  } else if (/^\/app\/installations\/(422|502)\/access_tokens$/.test(url)) {
    reply(res, url.includes('502') ? 502 : 422, { message: 'No token' })
  } else if (req.method === 'POST' && url === '/graphql') {
    reply(res, body.includes('broken') ? 502 : 200, { data: {} })
  } else if (req.method === 'GET' && url === '/repos/acme/widgets/pulls/5') {
    reply(res, 200, { number: 5 })
  } else if (req.method === 'GET' && url === '/repos/acme/widgets/pulls/403') {
    reply(
      res,
      403,
      { message: 'You have exceeded a secondary rate limit.' },
      { 'retry-after': '30' },
    )
  } else if (req.method === 'GET' && url === '/repos/acme/widgets/pulls/500') {
    reply(res, 502, { message: 'Bad gateway' })
  } else if (req.method === 'DELETE' && url === '/installation/token') {
    res.writeHead(204)
    res.end()
  } else {
    reply(res, 404, { message: 'Not Found' })
  }
}

beforeAll(async () => {
  privateKey = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey
  server = createServer((req, res) => {
    const chunks: Array<Buffer> = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => handle(req, res, Buffer.concat(chunks).toString('utf8')))
  })
  baseUrl = `http://127.0.0.1:${await listen(server)}`
  transport = octokitTransport({ appId: '12345', privateKey }, baseUrl)
})

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
})

const readWritable = () =>
  transport.request(
    { kind: 'installation', installationId: 78 },
    'GET /repos/{owner}/{repo}/pulls/{pull_number}',
    { owner: 'acme', repo: 'widgets', pull_number: 5 },
    {},
  )

const failedResolve = (installationId: number) =>
  rejectionOf(
    transport.request(
      { kind: 'installation', installationId, resolveIn: 900 },
      'POST /graphql',
      { query: 'mutation' },
      {},
    ),
  )

describe('octokit transport (loopback)', () => {
  it('signs app requests with a JWT and normalizes headers', async () => {
    seen = []
    const res = await transport.request({ kind: 'app' }, 'GET /app', {}, {})
    expect(res.status).toBe(200)
    expect(res.headers['x-ratelimit-remaining']).toBe('4999')
    expect(res.headers.etag).toBe('"app-v1"')
    expect(seen[0].authorization).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/i)
  })

  it('reports 304 as a response (not an error) when a validator matches', async () => {
    const res = await transport.request(
      { kind: 'app' },
      'GET /app',
      {},
      { 'if-none-match': '"app-v1"' },
    )
    expect(res.status).toBe(304)
    expect(res.data).toBeUndefined()
  })

  it('mints and uses an installation token for installation-scoped calls', async () => {
    seen = []
    const res = await transport.request(
      { kind: 'installation', installationId: 77 },
      'GET /repos/{owner}/{repo}/pulls/{pull_number}',
      { owner: 'acme', repo: 'widgets', pull_number: 5 },
      {},
    )
    expect(res.status).toBe(200)
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /app/installations/77',
      'POST /app/installations/77/access_tokens',
      'GET /repos/acme/widgets/pulls/5',
    ])
    expect(seen[1].authorization).toMatch(/^bearer /i) // minted with the app JWT
    expect(JSON.parse(seen[1].body)).toEqual({
      permissions: { metadata: 'read', contents: 'read', pull_requests: 'write' },
    })
    expect(seen[2].authorization).toBe(`token ${INSTALLATION_TOKEN}`)
  })

  it('keeps code read-only in normal tokens when the installation could write it', async () => {
    seen = []
    await readWritable()
    await readWritable()
    // The permissions and the token are both reused.
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /app/installations/78',
      'POST /app/installations/78/access_tokens',
      'GET /repos/acme/widgets/pulls/5',
      'GET /repos/acme/widgets/pulls/5',
    ])
    expect(JSON.parse(seen[1].body).permissions).toEqual({
      contents: 'read',
      metadata: 'read',
      pull_requests: 'write',
    })
  })

  it('resolves with a separate token for one repository and always revokes it', async () => {
    const scope = { kind: 'installation', installationId: 78, resolveIn: 900 } as const
    for (const query of ['mutation', 'broken']) {
      seen = []
      const sent = transport.request(scope, 'POST /graphql', { query }, {})
      if (query === 'broken') {
        expect(await rejectionOf(sent)).toMatchObject({ status: 502 })
      } else {
        expect((await sent).status).toBe(200)
      }
      expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
        'POST /app/installations/78/access_tokens',
        'POST /graphql',
        'DELETE /installation/token',
      ])
      expect(JSON.parse(seen[0].body)).toEqual({
        repository_ids: [900],
        permissions: { contents: 'write', pull_requests: 'write' },
      })
      expect(seen[1].authorization).toBe(`token ${RESOLVE_TOKEN}`)
      expect(seen[2].authorization).toMatch(new RegExp(`${RESOLVE_TOKEN}$`))
    }
  })

  it('mints a token limited to one repository with contents:read only', async () => {
    seen = []
    const token = await transport.installationToken(77, 900)
    expect(token).toBe(INSTALLATION_TOKEN)
    expect(JSON.parse(seen[0].body)).toEqual({
      repository_ids: [900],
      permissions: { contents: 'read' },
    })
  })

  it('says a resolve was never sent when its token request failed', async () => {
    seen = []
    const down = await failedResolve(502)
    expect(down).toBeInstanceOf(NotSentError)
    expect(down).toMatchObject({ status: 502, uncertain: false })
    // A refusal is final, not worth another try.
    const refused = await failedResolve(422)
    expect(refused).not.toBeInstanceOf(NotSentError)
    expect(refused).toMatchObject({ status: 422, uncertain: false })
    expect(seen.map((s) => s.url)).not.toContain('/graphql')
  })

  it('revokes a token using that token', async () => {
    seen = []
    await transport.revokeToken(INSTALLATION_TOKEN)
    expect(seen[0]).toMatchObject({ method: 'DELETE', url: '/installation/token' })
    expect(seen[0].authorization).toMatch(new RegExp(`${INSTALLATION_TOKEN}$`))
  })

  it('maps error responses, keeping the headers the rate-limit guard needs', async () => {
    const error = await rejectionOf(
      transport.request(
        { kind: 'installation', installationId: 77 },
        'GET /repos/{owner}/{repo}/pulls/{pull_number}',
        { owner: 'acme', repo: 'widgets', pull_number: 403 },
        {},
      ),
    )
    expect(error).toMatchObject({ status: 403, headers: { 'retry-after': '30' } })
    expect(error.message).toMatch(/secondary rate limit/)
  })

  it('maps a missing resource and an unreachable server', async () => {
    await expect(
      transport.request({ kind: 'app' }, 'GET /app/installations', {}, {}),
    ).rejects.toMatchObject({ status: 404, uncertain: false })

    // a port that was just open and is now closed: connection refused
    const probe = createServer()
    const closedPort = await listen(probe)
    await new Promise<void>((resolve) => {
      probe.close(() => resolve())
    })
    const dead = octokitTransport({ appId: '12345', privateKey }, `http://127.0.0.1:${closedPort}`)
    await expect(dead.request({ kind: 'app' }, 'GET /app', {}, {})).rejects.toMatchObject({
      status: 0,
      uncertain: true,
    })
  })

  it('works end to end under the guarded client: conditional GET and rate-limit backoff', async () => {
    seen = []
    const client = new GitHubClient(transport, { now: () => 1000, sleep: async () => undefined })
    const first = await client.get({ kind: 'app' }, 'GET /app', {}, { cache: true })
    const second = await client.get({ kind: 'app' }, 'GET /app', {}, { cache: true })
    expect(second.data).toEqual(first.data)
    expect(seen.map((s) => s.ifNoneMatch)).toEqual([undefined, '"app-v1"'])

    const scope = { kind: 'installation', installationId: 77 } as const
    const route = 'GET /repos/{owner}/{repo}/pulls/{pull_number}'
    const params = { owner: 'acme', repo: 'widgets', pull_number: 403 }
    await expect(client.get(scope, route, params)).rejects.toMatchObject({ retryAfterMs: 30_000 })
    const before = seen.length
    await expect(client.get(scope, route, params)).rejects.toMatchObject({ code: 'rate_limited' })
    expect(seen.length).toBe(before) // no request while backed off
  })

  it('retries an idempotent read on 502 but never a write', async () => {
    seen = []
    const client = new GitHubClient(transport, {
      now: () => 1000,
      sleep: async () => undefined,
      readRetries: 2,
    })
    const scope = { kind: 'installation', installationId: 77 } as const
    await expect(
      client.get(scope, 'GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        owner: 'acme',
        repo: 'widgets',
        pull_number: 500,
      }),
    ).rejects.toMatchObject({ status: 502 })
    expect(seen.filter((s) => s.url.endsWith('/pulls/500'))).toHaveLength(3)
  })
})
