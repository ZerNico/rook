import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { loadExternalLimits, SettingsError } from './settings'
import type { ExternalLimits } from './settings'

/** Repository root (apps/server/src -> ../../..). Used only for defaults. */
export const projectRoot = resolve(import.meta.dirname, '../../..')

export interface Cidr {
  readonly family: 4 | 6
  readonly bits: bigint
  readonly prefix: number
  readonly text: string
}

export type AuthConfig =
  | { readonly mode: 'local' }
  | {
      readonly mode: 'trusted-proxy'
      readonly trustedProxies: ReadonlyArray<Cidr>
      /** Lower-case header name. */
      readonly userHeader: string
      readonly allowedUsers: ReadonlyArray<string>
    }

export interface ServerConfig {
  readonly host: string
  readonly port: number
  readonly dataDir: string
  readonly webDist: string
  readonly auth: AuthConfig
  /** Exact origins (scheme://host[:port]) accepted for mutations in addition to the request host. */
  readonly origins: ReadonlyArray<string>
  /** Explicit root secret material from ROOK_SECRET or ROOK_SECRET_FILE. */
  readonly secret?: { readonly source: 'ROOK_SECRET' | 'ROOK_SECRET_FILE'; readonly value: string }
  readonly pollIntervalMs: number
  /** Set explicitly when serving over HTTPS, including behind a TLS terminator. */
  readonly secureCookies: boolean
  /** Review limits from ROOK_CONFIG_FILE and ROOK_REVIEW_*; read-only in the UI. */
  readonly review: ExternalLimits
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError'
}

type Env = Readonly<Record<string, string | undefined>>

const list = (value: string | undefined): Array<string> =>
  (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)

const ipToBigInt = (ip: string): { family: 4 | 6; value: bigint } | undefined => {
  const kind = isIP(ip)
  if (kind === 4) {
    const parts = ip.split('.').map(Number)
    return { family: 4, value: parts.reduce((acc, part) => (acc << 8n) | BigInt(part), 0n) }
  }
  if (kind === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
    if (mapped) {
      return ipToBigInt(mapped[1])
    }
    const halves = ip.split('::')
    const head = halves[0] ?? ''
    const tail = halves[1]
    const headParts = head ? head.split(':') : []
    const tailParts = tail ? tail.split(':') : []
    const missing = 8 - headParts.length - tailParts.length
    const groups = [
      ...headParts,
      ...Array<string>(tail === undefined ? 0 : missing).fill('0'),
      ...tailParts,
    ]
    if (groups.length !== 8) {
      return undefined
    }
    return {
      family: 6,
      value: groups.reduce(
        (acc, group) => (acc << 16n) | BigInt(Number.parseInt(group || '0', 16)),
        0n,
      ),
    }
  }
  return undefined
}

export const parseCidr = (text: string): Cidr => {
  const [address, prefixText] = text.split('/')
  const parsed = ipToBigInt(address ?? '')
  if (!parsed) {
    throw new ConfigError(`ROOK_TRUSTED_PROXIES: "${text}" is not an IP address or CIDR`)
  }
  const width = parsed.family === 4 ? 32 : 128
  const prefix = prefixText === undefined ? width : Number(prefixText)
  if (!Number.isInteger(prefix) || prefix < 1 || prefix > width) {
    // A zero-length prefix would trust every peer.
    throw new ConfigError(
      `ROOK_TRUSTED_PROXIES: "${text}" must use a prefix between 1 and ${width}`,
    )
  }
  if (parsed.family === 4 ? prefix < 8 : prefix < 16) {
    throw new ConfigError(
      `ROOK_TRUSTED_PROXIES: "${text}" is too broad. List the proxy address instead.`,
    )
  }
  const shift = BigInt(width - prefix)
  return { family: parsed.family, bits: (parsed.value >> shift) << shift, prefix, text }
}

export const cidrContains = (cidrs: ReadonlyArray<Cidr>, ip: string | undefined): boolean => {
  if (!ip) {
    return false
  }
  const parsed = ipToBigInt(ip)
  if (!parsed) {
    return false
  }
  return cidrs.some((cidr) => {
    if (cidr.family !== parsed.family) {
      return false
    }
    const shift = BigInt((cidr.family === 4 ? 32 : 128) - cidr.prefix)
    return (parsed.value >> shift) << shift === cidr.bits
  })
}

const HEADER_NAME = /^[A-Za-z0-9-]+$/
const FORBIDDEN_IDENTITY_HEADERS = new Set([
  'host',
  'cookie',
  'authorization',
  'origin',
  'x-forwarded-for',
  'forwarded',
  'x-real-ip',
])

const readSecret = (env: Env, readFile: (path: string) => string): ServerConfig['secret'] => {
  const direct = env.ROOK_SECRET
  const file = env.ROOK_SECRET_FILE
  if (direct !== undefined && file !== undefined) {
    throw new ConfigError('Set either ROOK_SECRET or ROOK_SECRET_FILE, not both')
  }
  if (direct !== undefined) {
    return { source: 'ROOK_SECRET', value: direct.trim() }
  }
  if (file !== undefined) {
    let value: string
    try {
      value = readFile(file)
    } catch {
      throw new ConfigError('ROOK_SECRET_FILE could not be read')
    }
    return { source: 'ROOK_SECRET_FILE', value: value.trim() }
  }
  return undefined
}

const parsePort = (value: string | undefined): number => {
  if (value === undefined) {
    return 3000
  }
  const port = Number(value)
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new ConfigError('ROOK_PORT is invalid')
  }
  return port
}

/** Deployment-only configuration. Read from ROOK_* environment only; never from the UI. */
export const loadConfig = (
  env: Env,
  readFile: (path: string) => string = () => {
    throw new Error('unavailable')
  },
): ServerConfig => {
  const modeText = env.ROOK_AUTH_MODE ?? 'local'
  let auth: AuthConfig
  if (modeText === 'local') {
    for (const key of [
      'ROOK_TRUSTED_PROXIES',
      'ROOK_AUTH_USER_HEADER',
      'ROOK_AUTH_ALLOWED_USERS',
    ]) {
      if (env[key] !== undefined) {
        throw new ConfigError(`${key} requires ROOK_AUTH_MODE=trusted-proxy`)
      }
    }
    auth = { mode: 'local' }
  } else if (modeText === 'trusted-proxy') {
    const proxies = list(env.ROOK_TRUSTED_PROXIES)
    const header = (env.ROOK_AUTH_USER_HEADER ?? '').trim()
    const users = list(env.ROOK_AUTH_ALLOWED_USERS)
    if (proxies.length === 0) {
      throw new ConfigError('trusted-proxy mode requires ROOK_TRUSTED_PROXIES')
    }
    if (!header) {
      throw new ConfigError('trusted-proxy mode requires ROOK_AUTH_USER_HEADER')
    }
    if (users.length === 0) {
      throw new ConfigError('trusted-proxy mode requires ROOK_AUTH_ALLOWED_USERS')
    }
    if (proxies.some((p) => p === '*' || p.includes('*'))) {
      throw new ConfigError('ROOK_TRUSTED_PROXIES must not contain wildcards')
    }
    if (users.some((u) => u.includes('*'))) {
      throw new ConfigError('ROOK_AUTH_ALLOWED_USERS must not contain wildcards')
    }
    if (!HEADER_NAME.test(header) || FORBIDDEN_IDENTITY_HEADERS.has(header.toLowerCase())) {
      throw new ConfigError('ROOK_AUTH_USER_HEADER is not an acceptable header name')
    }
    auth = {
      mode: 'trusted-proxy',
      trustedProxies: proxies.map(parseCidr),
      userHeader: header.toLowerCase(),
      allowedUsers: users,
    }
  } else {
    throw new ConfigError('ROOK_AUTH_MODE must be "local" or "trusted-proxy"')
  }

  const secure = env.ROOK_SECURE_COOKIES ?? 'false'
  if (secure !== 'true' && secure !== 'false') {
    throw new ConfigError('ROOK_SECURE_COOKIES must be "true" or "false"')
  }

  const origins = list(env.ROOK_ORIGINS).map((origin) => {
    let url: URL
    try {
      url = new URL(origin)
    } catch {
      throw new ConfigError(`ROOK_ORIGINS: "${origin}" is not a URL`)
    }
    if (url.origin !== origin.replace(/\/$/, '')) {
      throw new ConfigError(`ROOK_ORIGINS: use bare origins`)
    }
    return url.origin
  })

  const pollSeconds =
    env.ROOK_POLL_INTERVAL_SECONDS === undefined ? 30 : Number(env.ROOK_POLL_INTERVAL_SECONDS)
  if (!Number.isFinite(pollSeconds) || pollSeconds < 15) {
    throw new ConfigError('ROOK_POLL_INTERVAL_SECONDS must be at least 15')
  }

  let review: ExternalLimits
  try {
    review = loadExternalLimits(env, readFile)
  } catch (error) {
    throw new ConfigError(
      error instanceof SettingsError ? error.message : 'Invalid review settings',
    )
  }

  return {
    host: env.ROOK_HOST ?? '127.0.0.1',
    port: parsePort(env.ROOK_PORT),
    dataDir: resolve(env.ROOK_DATA_DIR ?? resolve(projectRoot, '.rook')),
    webDist: resolve(env.ROOK_WEB_DIST ?? resolve(projectRoot, 'apps/web/dist')),
    auth,
    origins,
    secret: readSecret(env, readFile),
    pollIntervalMs: pollSeconds * 1000,
    secureCookies: secure === 'true',
    review,
  }
}
