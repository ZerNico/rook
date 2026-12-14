import { betterAuth } from 'better-auth'
import type { BetterAuthOptions } from 'better-auth'
import { username } from 'better-auth/plugins/username'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

/**
 * Better Auth owns password hashing, sessions, expiry and revocation. Rook owns
 * bootstrap and access policy: there is no public sign-up route and Better
 * Auth's HTTP handler is never mounted. Auth tables live in a separate SQLite
 * file (auth.sqlite) so each table has exactly one migration owner.
 */

export const AUTH_DB_FILE = 'auth.sqlite'
export const SETUP_TOKEN_FILE = 'setup-token'
/** Reserved, non-routable address. Better Auth requires an email; nobody receives mail. */
export const adminEmail = (name: string) => `${name}@operator.rook.invalid`

const authMigrationsFolder = fileURLToPath(new URL('../auth-migrations', import.meta.url))

/** Rook is the only configuration surface: ambient Better Auth variables must not apply. */
export const scrubAuthEnvironment = (env: NodeJS.ProcessEnv = process.env) => {
  for (const key of Object.keys(env)) {
    if (key.startsWith('BETTER_AUTH') || key === 'AUTH_SECRET') {
      delete env[key]
    }
  }
}

export const authOptions = (options: {
  database: DatabaseSync
  authKey: string
  baseURL: string
  secureCookies: boolean
}) =>
  ({
    appName: 'Rook',
    baseURL: options.baseURL,
    basePath: '/api/auth',
    secret: options.authKey,
    secrets: [{ version: 1, value: options.authKey }],
    database: options.database,
    telemetry: { enabled: false },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 12,
      maxPasswordLength: 256,
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24,
      cookieCache: { enabled: false },
    },
    rateLimit: { enabled: false },
    advanced: {
      useSecureCookies: options.secureCookies,
      cookiePrefix: 'rook',
      defaultCookieAttributes: { sameSite: 'strict', httpOnly: true, path: '/' },
      disableCSRFCheck: false,
    },
    logger: { disabled: true },
    plugins: [
      username({ minUsernameLength: 3, maxUsernameLength: 32, usernameValidator: validUsername }),
    ],
  }) satisfies BetterAuthOptions

const createAuth = (options: Parameters<typeof authOptions>[0]) => betterAuth(authOptions(options))
export type AuthInstance = ReturnType<typeof createAuth>

/** Apply reviewed auth SQL (generated from Better Auth's schema at development time). */
export const migrateAuth = (database: DatabaseSync) => {
  database.exec(
    'create table if not exists rook_auth_migrations (name text primary key, applied_at text not null)',
  )
  const applied = new Set(
    database
      .prepare('select name from rook_auth_migrations')
      .all()
      .map((row) => String(row.name)),
  )
  const files = readdirSync(authMigrationsFolder)
    .filter((name) => name.endsWith('.sql'))
    .sort()
  for (const name of files) {
    if (applied.has(name)) {
      continue
    }
    const sqlText = readFileSync(join(authMigrationsFolder, name), 'utf8')
    database.exec('begin immediate')
    try {
      database.exec(sqlText)
      database
        .prepare('insert into rook_auth_migrations (name, applied_at) values (?, ?)')
        .run(name, new Date().toISOString())
      database.exec('commit')
    } catch (error) {
      database.exec('rollback')
      throw error
    }
  }
}

export class AuthError extends Error {
  override readonly name = 'AuthError'
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

const sha256 = (value: string) => createHash('sha256').update(value).digest()

export interface LocalAuth {
  readonly auth: AuthInstance
  hasAdmin(): boolean
  /** Path of the one-time setup token file, if setup is pending. */
  setupTokenPath(): string | undefined
  setup(input: { token: string; username: string; password: string }): Promise<Headers>
  login(input: { username: string; password: string }): Promise<Headers>
  logout(headers: Headers): Promise<Headers>
  session(headers: Headers): Promise<{ username: string; userId: string } | undefined>
  resetPassword(username: string, password: string): Promise<void>
  close(): void
}

const cookieHeaders = (headers: Headers) => {
  // Only forward the cookie: Rook performs its own same-origin checks.
  const forwarded = new Headers()
  const cookie = headers.get('cookie')
  if (cookie) {
    forwarded.set('cookie', cookie)
  }
  return forwarded
}

const validUsername = (name: string) => /^[a-z0-9_.-]{3,32}$/.test(name)

export const openLocalAuth = (options: {
  dataDir: string
  authKey: string
  baseURL: string
  secureCookies: boolean
}): LocalAuth => {
  scrubAuthEnvironment()
  const database = new DatabaseSync(join(options.dataDir, AUTH_DB_FILE))
  chmodSync(join(options.dataDir, AUTH_DB_FILE), 0o600)
  database.exec('pragma journal_mode = wal; pragma busy_timeout = 5000; pragma foreign_keys = on;')
  migrateAuth(database)
  const auth = createAuth({ database, ...options })
  const tokenPath = join(options.dataDir, SETUP_TOKEN_FILE)

  const hasAdmin = () => {
    const row = database.prepare('select count(*) as n from user').get()
    return Number(row?.n ?? 0) > 0
  }

  const ensureSetupToken = () => {
    if (hasAdmin()) {
      rmSync(tokenPath, { force: true })
      return
    }
    if (!existsSync(tokenPath)) {
      writeFileSync(tokenPath, `${randomBytes(24).toString('base64url')}\n`, {
        mode: 0o600,
        flag: 'wx',
      })
      chmodSync(tokenPath, 0o600)
    }
  }
  ensureSetupToken()

  const signIn = async (name: string, password: string) => {
    try {
      const response = await auth.api.signInUsername({
        body: { username: name, password, rememberMe: true },
        headers: new Headers(),
        asResponse: true,
      })
      if (!response.ok) {
        throw new AuthError(401, 'Invalid username or password')
      }
      return response.headers
    } catch (error) {
      if (error instanceof AuthError) {
        throw error
      }
      throw new AuthError(401, 'Invalid username or password')
    }
  }

  let setupInFlight = false

  return {
    auth,
    hasAdmin,
    setupTokenPath: () => (hasAdmin() ? undefined : tokenPath),

    async setup({ token, username: rawName, password }) {
      if (hasAdmin()) {
        throw new AuthError(409, 'Setup is already complete')
      }
      if (setupInFlight) {
        throw new AuthError(409, 'Setup is in progress')
      }
      let expected: string
      try {
        expected = readFileSync(tokenPath, 'utf8').trim()
      } catch {
        throw new AuthError(
          403,
          'The setup token is unavailable. Restart Rook to create a new one.',
        )
      }
      if (!timingSafeEqual(sha256(token.trim()), sha256(expected))) {
        throw new AuthError(403, 'Invalid setup token')
      }
      const name = rawName.trim().toLowerCase()
      if (!validUsername(name)) {
        throw new AuthError(
          400,
          'Username must be 3-32 characters: lowercase letters, digits, ".", "_" or "-"',
        )
      }
      if (password.length < 12 || password.length > 256) {
        throw new AuthError(400, 'Password must be 12-256 characters')
      }
      setupInFlight = true
      try {
        const ctx = await auth.$context
        const hash = await ctx.password.hash(password)
        // Mirrors Better Auth's own sign-up path, server-side only.
        const user = await ctx.internalAdapter.createUser(
          {
            email: adminEmail(name),
            emailVerified: true,
            name,
            username: name,
            displayUsername: rawName.trim(),
          },
          { method: 'email-password' },
        )
        await ctx.internalAdapter.linkAccount({
          userId: user.id,
          providerId: 'credential',
          accountId: user.id,
          password: hash,
        })
        rmSync(tokenPath, { force: true })
      } finally {
        setupInFlight = false
      }
      return signIn(name, password)
    },

    login: ({ username: name, password }) => signIn(name.trim().toLowerCase(), password),

    async logout(headers) {
      const response = await auth.api.signOut({ headers: cookieHeaders(headers), asResponse: true })
      return response.headers
    },

    async session(headers) {
      if (!headers.get('cookie')) {
        return undefined
      }
      const result = await auth.api.getSession({
        headers: cookieHeaders(headers),
        query: { disableCookieCache: true, disableRefresh: false },
      })
      if (!result) {
        return undefined
      }
      const user = result.user as { id: string; username?: string | null; name: string }
      return { userId: user.id, username: user.username ?? user.name }
    },

    async resetPassword(rawName, password) {
      const name = rawName.trim().toLowerCase()
      if (password.length < 12 || password.length > 256) {
        throw new AuthError(400, 'Password must be 12-256 characters')
      }
      const ctx = await auth.$context
      const row = database.prepare('select id from user where username = ?').get(name)
      if (!row) {
        throw new AuthError(404, 'No such user')
      }
      const userId = String(row.id)
      await ctx.internalAdapter.updatePassword(userId, await ctx.password.hash(password))
      await ctx.internalAdapter.deleteUserSessions(userId)
    },

    close: () => database.close(),
  }
}
