import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { safeMessage } from './app'
import { cidrContains, ConfigError, loadConfig, parseCidr } from './config'
import { toNumber } from './db/store'
import { Hub } from './hub'
import {
  decodeRoot,
  deriveKeys,
  instanceMarker,
  markerMatches,
  open,
  resolveRoot,
  seal,
  SecretError,
  VaultError,
} from './secret'

const dirs: Array<string> = []
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rook-unit-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const proxyEnv = {
  ROOK_AUTH_MODE: 'trusted-proxy',
  ROOK_TRUSTED_PROXIES: '172.30.0.5/32',
  ROOK_AUTH_USER_HEADER: 'Remote-User',
  ROOK_AUTH_ALLOWED_USERS: 'operator',
}

describe('deployment config', () => {
  it('never silently disables secure cookies for an invalid setting', () => {
    expect(loadConfig({ ROOK_SECURE_COOKIES: 'true' }).secureCookies).toBe(true)
    expect(loadConfig({ ROOK_SECURE_COOKIES: 'false' }).secureCookies).toBe(false)
    for (const value of ['TRUE', 'yes', '1', '']) {
      expect(() => loadConfig({ ROOK_SECURE_COOKIES: value })).toThrow(/ROOK_SECURE_COOKIES/)
    }
  })

  it('defaults to local auth on loopback', () => {
    const config = loadConfig({})
    expect(config.auth.mode).toBe('local')
    expect(config.host).toBe('127.0.0.1')
    expect(config.port).toBe(3000)
  })

  it('polls every 30 seconds by default and never faster than every 15', () => {
    expect(loadConfig({}).pollIntervalMs).toBe(30_000)
    expect(loadConfig({ ROOK_POLL_INTERVAL_SECONDS: '15' }).pollIntervalMs).toBe(15_000)
    expect(() => loadConfig({ ROOK_POLL_INTERVAL_SECONDS: '14' })).toThrow(/at least 15/)
  })

  it('parses trusted proxy mode', () => {
    const config = loadConfig(proxyEnv)
    expect(config.auth).toMatchObject({
      mode: 'trusted-proxy',
      userHeader: 'remote-user',
      allowedUsers: ['operator'],
    })
  })

  it.each([
    ['ROOK_TRUSTED_PROXIES', undefined],
    ['ROOK_AUTH_USER_HEADER', undefined],
    ['ROOK_AUTH_ALLOWED_USERS', undefined],
    ['ROOK_TRUSTED_PROXIES', '*'],
    ['ROOK_TRUSTED_PROXIES', '0.0.0.0/0'],
    ['ROOK_TRUSTED_PROXIES', '10.0.0.0/4'],
    ['ROOK_TRUSTED_PROXIES', '::/0'],
    ['ROOK_TRUSTED_PROXIES', 'proxy.local'],
    ['ROOK_AUTH_ALLOWED_USERS', '*'],
    ['ROOK_AUTH_USER_HEADER', 'X-Forwarded-For'],
    ['ROOK_AUTH_USER_HEADER', 'Cookie'],
    ['ROOK_AUTH_USER_HEADER', 'bad header'],
  ])('rejects proxy config with %s=%s', (key, value) => {
    const env: Record<string, string | undefined> = { ...proxyEnv, [key]: value }
    expect(() => loadConfig(env)).toThrow(ConfigError)
  })

  it('rejects proxy settings in local mode and unknown modes', () => {
    expect(() => loadConfig({ ROOK_TRUSTED_PROXIES: '10.0.0.1' })).toThrow(ConfigError)
    expect(() => loadConfig({ ROOK_AUTH_MODE: 'none' })).toThrow(ConfigError)
  })

  it('rejects both ROOK_SECRET and ROOK_SECRET_FILE', () => {
    expect(() => loadConfig({ ROOK_SECRET: 'x', ROOK_SECRET_FILE: '/x' }, () => 'y')).toThrow(
      /not both/,
    )
  })

  it('matches only the socket peer against CIDRs', () => {
    const cidrs = [parseCidr('172.30.0.5/32'), parseCidr('fd00::/64')]
    expect(cidrContains(cidrs, '172.30.0.5')).toBe(true)
    expect(cidrContains(cidrs, '::ffff:172.30.0.5')).toBe(true)
    expect(cidrContains(cidrs, '172.30.0.6')).toBe(false)
    expect(cidrContains(cidrs, 'fd00::1')).toBe(true)
    expect(cidrContains(cidrs, 'fd01::1')).toBe(false)
    expect(cidrContains(cidrs, undefined)).toBe(false)
  })
})

describe('root secret and derived keys', () => {
  const root = Buffer.alloc(32, 7)
  const encoded = root.toString('base64')

  it('requires exactly 32 Base64 bytes', () => {
    expect(decodeRoot(encoded, 'x')).toEqual(root)
    expect(() => decodeRoot('short', 'x')).toThrow(SecretError)
    expect(() => decodeRoot(Buffer.alloc(31).toString('base64'), 'x')).toThrow(SecretError)
  })

  it('derives distinct purpose keys deterministically', () => {
    const a = deriveKeys(root)
    const b = deriveKeys(root)
    expect(a.auth).toBe(b.auth)
    expect(Buffer.from(a.auth, 'base64').equals(a.credentials)).toBe(false)
    expect(a.credentials.equals(a.marker)).toBe(false)
    expect(Buffer.from(a.auth, 'base64').equals(root)).toBe(false)
  })

  it('creates an owner-only secret once and reuses it', () => {
    const dir = temp()
    const first = resolveRoot({ dataDir: dir, initialized: false })
    expect(first.source).toBe('generated')
    expect(statSync(join(dir, 'rook.secret')).mode & 0o777).toBe(0o600)
    const second = resolveRoot({ dataDir: dir, initialized: true })
    expect(second.source).toBe('data-file')
    expect(second.root.equals(first.root)).toBe(true)
  })

  it('never generates a replacement for an initialized instance', () => {
    const dir = temp()
    expect(() => resolveRoot({ dataDir: dir, initialized: true })).toThrow(/will not be generated/)
  })

  it('prefers explicit secrets and validates them', () => {
    const dir = temp()
    writeFileSync(join(dir, 'rook.secret'), Buffer.alloc(32, 1).toString('base64'))
    const explicit = resolveRoot({
      dataDir: dir,
      initialized: true,
      explicit: { source: 'ROOK_SECRET', value: encoded },
    })
    expect(explicit.root.equals(root)).toBe(true)
    expect(() =>
      resolveRoot({
        dataDir: dir,
        initialized: false,
        explicit: { source: 'ROOK_SECRET_FILE', value: 'nope' },
      }),
    ).toThrow(/ROOK_SECRET_FILE/)
  })

  it('authenticates the instance marker', () => {
    const keys = deriveKeys(root)
    const marker = instanceMarker(keys, 'instance-1')
    expect(markerMatches(keys, 'instance-1', marker)).toBe(true)
    expect(markerMatches(deriveKeys(Buffer.alloc(32, 8)), 'instance-1', marker)).toBe(false)
    expect(markerMatches(keys, 'instance-2', marker)).toBe(false)
  })
})

describe('credential vault', () => {
  const key = deriveKeys(Buffer.alloc(32, 3)).credentials

  it('round-trips with a fresh nonce each time', () => {
    const a = seal(key, 'provider:1:apiKey', 'sk-synthetic')
    const b = seal(key, 'provider:1:apiKey', 'sk-synthetic')
    expect(a).not.toBe(b)
    expect(a).not.toContain('sk-synthetic')
    expect(open(key, 'provider:1:apiKey', a)).toBe('sk-synthetic')
  })

  it('rejects tampering, swapped records and wrong keys', () => {
    const sealed = seal(key, 'provider:1:apiKey', 'secret-value')
    const [v, n, c, t] = sealed.split('.')
    const flipped = Buffer.from(c, 'base64')
    flipped[0] = flipped[0] ^ 1
    expect(() =>
      open(key, 'provider:1:apiKey', [v, n, flipped.toString('base64'), t].join('.')),
    ).toThrow(VaultError)
    expect(() => open(key, 'provider:2:apiKey', sealed)).toThrow(VaultError)
    expect(() =>
      open(deriveKeys(Buffer.alloc(32, 4)).credentials, 'provider:1:apiKey', sealed),
    ).toThrow(VaultError)
    expect(() => open(key, 'provider:1:apiKey', 'v0.x.y.z')).toThrow(VaultError)
  })
})

describe('helpers', () => {
  it('redacts secrets and bounds error messages', () => {
    const message = safeMessage(
      new Error('failed with key sk-abcdefghijklmnopqrstu and secret-123456'),
      ['secret-123456'],
    )
    expect(message).not.toContain('sk-abcdefghijklmnopqrstu')
    expect(message).not.toContain('secret-123456')
    expect(
      safeMessage(new Error('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----')),
    ).toBe('[redacted]')
    expect(safeMessage('x'.repeat(2000)).length).toBeLessThan(510)
  })

  it('converts SQLite bigint values at JSON boundaries', () => {
    expect(toNumber(5n)).toBe(5)
    expect(toNumber(null)).toBe(0)
    expect(() => toNumber(2n ** 60n)).toThrow(RangeError)
  })

  it('wakes waiters on notify and on abort', async () => {
    const hub = new Hub()
    const controller = new AbortController()
    const waiting = hub.wait(10_000, controller.signal)
    expect(hub.size).toBe(1)
    hub.notify()
    await waiting
    const aborted = hub.wait(10_000, controller.signal)
    controller.abort()
    await aborted
    expect(hub.size).toBe(0)
  })

  it('reads ROOK_SECRET_FILE without exposing its content in errors', () => {
    const dir = temp()
    const path = join(dir, 's')
    writeFileSync(path, 'abc')
    expect(
      loadConfig({ ROOK_SECRET_FILE: path }, (p) => readFileSync(p, 'utf8')).secret?.value,
    ).toBe('abc')
    expect(() =>
      loadConfig({ ROOK_SECRET_FILE: join(dir, 'missing') }, (p) => readFileSync(p, 'utf8')),
    ).toThrow('ROOK_SECRET_FILE could not be read')
  })
})
