// Helper for scripts/smoke-image.sh. Plain Node 24, no dependencies.
//
// Container steps run inside a disposable container: the shell script pipes this file to
// `docker exec -i <container> node --input-type=module -` and selects the step with
// SMOKE_STEP. Requests go to the container's own loopback address, so the container needs
// no network. Credentials arrive in the environment, never in arguments. Output is limited
// to fixed labels and status codes: response bodies and credentials are never printed.
// A step that issues a session prints only the Cookie header value on stdout.
//
// The host-only step `redact` filters stdin and replaces the values of the secret
// variables, for logs shown after a failure.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { networkInterfaces } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'

const { env } = process
const step = env.SMOKE_STEP ?? ''
const port = Number(env.ROOK_PORT ?? 3000)
const host = `127.0.0.1:${port}`
const sameOrigin = `http://${host}`
const username = env.SMOKE_USERNAME ?? ''
const password = env.SMOKE_PASSWORD ?? ''
const dataDir = env.ROOK_DATA_DIR ?? '/data'
const SECRET_VARIABLES = ['SMOKE_PASSWORD', 'SMOKE_COOKIE']

// Distinct values the steps write to the settings store and expect back after restart.
const EXPECTED = { maxFindings: 7, maxFiles: 123 }

class Failure extends Error {
  name = 'Failure'
}

const check = (condition, label) => {
  if (!condition) {
    throw new Failure(label)
  }
}

/** Cookie header value from Set-Cookie headers; expired or emptied cookies are dropped. */
const cookieHeader = (setCookies, previous = '') => {
  const jar = new Map()
  for (const pair of previous.split('; ')) {
    const at = pair.indexOf('=')
    if (at > 0) {
      jar.set(pair.slice(0, at), pair.slice(at + 1))
    }
  }
  for (const line of setCookies) {
    const [pair, ...attributes] = line.split(';')
    const at = pair.indexOf('=')
    if (at <= 0) {
      continue
    }
    const name = pair.slice(0, at).trim()
    const value = pair.slice(at + 1).trim()
    const expired = attributes.some((attribute) => /^\s*max-age\s*=\s*0*$/i.test(attribute))
    if (value === '' || expired) {
      jar.delete(name)
    } else {
      jar.set(name, value)
    }
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
}

/**
 * One JSON request to the server. Mutations carry a same-origin Origin header unless
 * `origin` is overridden (a string) or omitted (null).
 */
const call = (method, path, { body, cookie = '', origin } = {}) =>
  new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const headers = { host }
    if (payload !== undefined) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = Buffer.byteLength(payload)
    }
    if (cookie) {
      headers.cookie = cookie
    }
    const mutation = method !== 'GET'
    const claimed = origin === undefined ? (mutation ? sameOrigin : null) : origin
    if (claimed !== null) {
      headers.origin = claimed
    }
    const req = request(
      { host: '127.0.0.1', port, method, path, headers, timeout: 10_000 },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          let json
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          } catch {
            json = undefined
          }
          resolve({
            status: response.statusCode ?? 0,
            json,
            cookie: cookieHeader(response.headers['set-cookie'] ?? [], cookie),
          })
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(payload)
  })

const get = (path, options) => call('GET', path, options)
const post = (path, body, options) => call('POST', path, { ...options, body })

const settingsOf = async (cookie) => {
  const response = await get('/api/settings', { cookie })
  check(response.status === 200, `settings read returned ${response.status}`)
  return response.json ?? {}
}

const checkSettings = (settings, label) => {
  for (const [key, value] of Object.entries(EXPECTED)) {
    check(
      settings[key]?.value === value && settings[key]?.source === 'database',
      `${label}: ${key} is not the persisted override`,
    )
  }
}

const checkSession = async (cookie, label) => {
  const status = await get('/api/status', { cookie })
  check(
    status.status === 200 &&
      status.json?.auth === 'authenticated' &&
      status.json?.username === username,
    `${label}: session is not authenticated as the operator`,
  )
}

const login = async (candidate) =>
  post('/api/login', { username, password: candidate }, { cookie: '' })

const steps = {
  /** Wait until the server answers on loopback. */
  async wait() {
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      try {
        const response = await get('/api/status')
        if (response.status === 200) {
          return
        }
      } catch {
        // Not listening yet.
      }
      await sleep(500)
    }
    throw new Failure('server did not answer on loopback within 60s')
  },

  /** Process and filesystem hardening that compose.yaml requests. */
  async hardening() {
    check(process.getuid?.() !== 0, 'process runs as root')
    const caps = /^CapEff:\s*([0-9a-f]+)$/m.exec(readFileSync('/proc/self/status', 'utf8'))
    check(caps !== null && /^0+$/.test(caps[1]), 'process has effective capabilities')
    let wrote = false
    try {
      writeFileSync('/app/.smoke-probe', 'x')
      wrote = true
    } catch {
      // Expected: read-only root filesystem.
    }
    if (wrote) {
      rmSync('/app/.smoke-probe', { force: true })
    }
    check(!wrote, 'root filesystem is writable')
    const probe = `${dataDir}/.smoke-probe`
    writeFileSync(probe, 'x')
    rmSync(probe)
    for (const addresses of Object.values(networkInterfaces())) {
      for (const address of addresses ?? []) {
        check(address.internal, 'container has a non-loopback network interface')
      }
    }
  },

  /** First-run setup. Prints the new session's cookie. */
  async setup() {
    const first = await get('/api/status')
    check(
      first.status === 200 && first.json?.auth === 'setup' && first.json?.mode === 'local',
      'fresh instance does not report setup',
    )
    check((await get('/api/settings')).status === 401, 'anonymous settings read was not refused')
    const attempt = { username, password }
    check(
      (await post('/api/login', attempt, { origin: 'http://evil.invalid' })).status === 403,
      'cross-origin mutation was not refused',
    )
    check(
      (await post('/api/login', attempt, { origin: null })).status === 403,
      'mutation without origin was not refused',
    )
    const tokenFile = `${dataDir}/setup-token`
    check(existsSync(tokenFile), 'setup token file is missing')
    const token = readFileSync(tokenFile, 'utf8').trim()
    const wrong = await post('/api/setup', { ...attempt, token: `${token}x` })
    check(wrong.status === 403, `setup with a wrong token returned ${wrong.status}`)
    check(existsSync(tokenFile), 'setup token was consumed by a failed attempt')
    const done = await post('/api/setup', { ...attempt, token })
    check(done.status === 200, `setup returned ${done.status}`)
    check(
      done.json?.auth === 'authenticated' && done.json?.username === username,
      'setup did not sign the operator in',
    )
    check(done.cookie !== '', 'setup did not issue a session cookie')
    check(!existsSync(tokenFile), 'setup token survived a successful setup')
    const again = await post('/api/setup', { ...attempt, token })
    check(again.status === 409, `second setup returned ${again.status}`)
    await checkSession(done.cookie, 'after setup')
    process.stdout.write(done.cookie)
  },

  /** Save settings, sign in again and revoke the first session. Prints the second cookie. */
  async configure() {
    const first = env.SMOKE_COOKIE ?? ''
    const before = await settingsOf(first)
    for (const [key, value] of Object.entries(EXPECTED)) {
      check(
        before[key]?.source === 'default' && before[key]?.value !== value,
        `${key} must start at its default for this check`,
      )
    }
    const saved = await call('PATCH', '/api/settings', { cookie: first, body: EXPECTED })
    check(saved.status === 200, `settings update returned ${saved.status}`)
    checkSettings(saved.json ?? {}, 'update response')
    checkSettings(await settingsOf(first), 'read after update')

    const wrong = await login(`${password}x`)
    check(wrong.status === 401, `login with a wrong password returned ${wrong.status}`)
    const second = await login(password)
    check(second.status === 200 && second.cookie !== '', `login returned ${second.status}`)
    await checkSession(second.cookie, 'after login')

    const out = await post('/api/logout', {}, { cookie: first })
    check(out.status === 200, `logout returned ${out.status}`)
    check(
      (await get('/api/settings', { cookie: first })).status === 401,
      'a signed-out session still works',
    )
    await checkSession(second.cookie, 'other session after logout')
    process.stdout.write(second.cookie)
  },

  /** Persisted state after a restart, upgrade or restore. */
  async verify() {
    const cookie = env.SMOKE_COOKIE ?? ''
    const anonymous = await get('/api/status')
    check(
      anonymous.status === 200 && anonymous.json?.auth === 'anonymous',
      'initialized instance does not report anonymous',
    )
    check((await get('/api/settings')).status === 401, 'anonymous settings read was not refused')
    check(!existsSync(`${dataDir}/setup-token`), 'setup token reappeared')
    await checkSession(cookie, 'persisted session')
    checkSettings(await settingsOf(cookie), 'persisted settings')
    const wrong = await login(`${password}x`)
    check(wrong.status === 401, `login with a wrong password returned ${wrong.status}`)
    const fresh = await login(password)
    check(fresh.status === 200 && fresh.cookie !== '', `login returned ${fresh.status}`)
    await checkSession(fresh.cookie, 'new login')
  },
}

const redact = async () => {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(chunk)
  }
  let text = Buffer.concat(chunks).toString('utf8')
  for (const name of SECRET_VARIABLES) {
    const value = env[name]
    if (value) {
      text = text.split(value).join('[redacted]')
    }
  }
  process.stdout.write(text)
}

try {
  if (step === 'redact') {
    await redact()
  } else if (Object.hasOwn(steps, step)) {
    await steps[step]()
  } else {
    throw new Failure('unknown step')
  }
} catch (error) {
  // Only fixed labels reach the output; a thrown system error is reduced to its code.
  const reason =
    error?.name === 'Failure'
      ? error.message
      : `unexpected error (${error?.code ?? error?.name ?? 'unknown'})`
  process.stderr.write(`smoke: ${step || 'unknown'}: ${reason}\n`)
  process.exitCode = 1
}
