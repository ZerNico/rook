import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  writeSync,
  fsyncSync,
  chmodSync,
} from 'node:fs'
import { join } from 'node:path'

export class SecretError extends Error {
  override readonly name = 'SecretError'
}

/** Purpose labels are stable; changing one invalidates everything derived from it. */
const PURPOSE = {
  auth: 'rook/auth/v1',
  credentials: 'rook/credentials/v1',
  marker: 'rook/instance-marker/v1',
  description: 'rook/pr-description/v1',
} as const

export interface Keys {
  /** Base64 auth subkey passed to Better Auth only. */
  readonly auth: string
  readonly credentials: Buffer
  readonly marker: Buffer
  readonly description: Buffer
}

export const SECRET_FILE_NAME = 'rook.secret'

export const decodeRoot = (text: string, source: string): Buffer => {
  const trimmed = text.trim()
  const bytes = /^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)
    ? Buffer.from(trimmed, 'base64')
    : Buffer.alloc(0)
  if (bytes.length !== 32 || bytes.toString('base64') !== trimmed) {
    throw new SecretError(
      `${source} must contain exactly 32 random bytes encoded as Base64 (for example: openssl rand -base64 32)`,
    )
  }
  return bytes
}

const derive = (root: Buffer, purpose: string): Buffer =>
  Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), purpose, 32))

export const deriveKeys = (root: Buffer): Keys => ({
  auth: derive(root, PURPOSE.auth).toString('base64'),
  credentials: derive(root, PURPOSE.credentials),
  marker: derive(root, PURPOSE.marker),
  description: derive(root, PURPOSE.description),
})

export const instanceMarker = (keys: Keys, instanceId: string): string =>
  createHmac('sha256', keys.marker).update(`rook-instance:${instanceId}`).digest('base64')

export const markerMatches = (keys: Keys, instanceId: string, marker: string): boolean => {
  const expected = Buffer.from(instanceMarker(keys, instanceId))
  const actual = Buffer.from(marker)
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

export type RootSource = 'ROOK_SECRET' | 'ROOK_SECRET_FILE' | 'data-file' | 'generated'

/**
 * Resolve the root secret. Explicit configuration wins. Otherwise reuse
 * `<dataDir>/rook.secret`. A new file is created only for an uninitialized
 * instance; an initialized instance never gets a replacement key.
 */
export const resolveRoot = (options: {
  readonly dataDir: string
  readonly explicit?: {
    readonly source: 'ROOK_SECRET' | 'ROOK_SECRET_FILE'
    readonly value: string
  }
  readonly initialized: boolean
}): { root: Buffer; source: RootSource } => {
  if (options.explicit) {
    return {
      root: decodeRoot(options.explicit.value, options.explicit.source),
      source: options.explicit.source,
    }
  }
  const path = join(options.dataDir, SECRET_FILE_NAME)
  if (existsSync(path)) {
    return { root: decodeRoot(readFileSync(path, 'utf8'), path), source: 'data-file' }
  }
  if (options.initialized) {
    throw new SecretError(
      `This Rook instance is initialized but its root secret is missing. Restore ${SECRET_FILE_NAME} from your backup into the data directory, or set ROOK_SECRET_FILE. A new secret cannot decrypt existing data and will not be generated.`,
    )
  }
  const root = randomBytes(32)
  let fd: number
  try {
    // 'wx' fails if another process created the file first; never overwrite.
    fd = openSync(path, 'wx', 0o600)
  } catch {
    return { root: decodeRoot(readFileSync(path, 'utf8'), path), source: 'data-file' }
  }
  try {
    writeSync(fd, `${root.toString('base64')}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  chmodSync(path, 0o600)
  return { root, source: 'generated' }
}

// --- Credential vault: AES-256-GCM, random 96-bit nonce, record identity as AAD ---

const VAULT_VERSION = 'v1'

export const seal = (key: Buffer, identity: string, plaintext: string): string => {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(identity))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return [
    VAULT_VERSION,
    nonce.toString('base64'),
    ciphertext.toString('base64'),
    tag.toString('base64'),
  ].join('.')
}

export class VaultError extends Error {
  override readonly name = 'VaultError'
}

export const open = (key: Buffer, identity: string, sealed: string): string => {
  const [version, nonce, ciphertext, tag] = sealed.split('.')
  if (version !== VAULT_VERSION || !nonce || ciphertext === undefined || !tag) {
    throw new VaultError('Stored credential has an unsupported format')
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64'))
    decipher.setAAD(Buffer.from(identity))
    decipher.setAuthTag(Buffer.from(tag, 'base64'))
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8')
  } catch {
    throw new VaultError(
      'Stored credential could not be decrypted (wrong root secret or tampered data)',
    )
  }
}
