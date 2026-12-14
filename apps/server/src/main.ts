import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Effect } from 'effect'
import { ConfigError, loadConfig } from './config'
import { consoleLogger, DB_FILE, start } from './server'
import { SecretError, deriveKeys, markerMatches, resolveRoot } from './secret'
import { openLocalAuth, AuthError, scrubAuthEnvironment } from './auth'
import { openStore } from './db/store'
import { safeMessage } from './app'

scrubAuthEnvironment()

const fatal = (error: unknown): never => {
  const known =
    error instanceof ConfigError || error instanceof SecretError || error instanceof AuthError
  process.stderr.write(`rook: ${known ? (error as Error).message : safeMessage(error)}`)
  process.exit(1)
}

/** Read a line without echo on a TTY; read the first stdin line otherwise. */
const readPassword = async (prompt: string): Promise<string> => {
  const { stdin, stdout } = process
  if (!stdin.isTTY) {
    const rl = createInterface({ input: stdin })
    for await (const line of rl) {
      rl.close()
      return line
    }
    return ''
  }
  stdout.write(prompt)
  stdin.setRawMode(true)
  stdin.resume()
  stdin.setEncoding('utf8')
  try {
    return await new Promise<string>((resolve, reject) => {
      let value = ''
      const onData = (chunk: string) => {
        for (const char of chunk) {
          if (char === '\r' || char === '\n') {
            stdin.off('data', onData)
            resolve(value)
            return
          }
          if (char === '\u0003') {
            stdin.off('data', onData)
            reject(new ConfigError('Cancelled'))
            return
          }
          value = char === '\u007f' ? value.slice(0, -1) : value + char
        }
      }
      stdin.on('data', onData)
    })
  } finally {
    stdin.setRawMode(false)
    stdin.pause()
    stdout.write('\n')
  }
}

/** Local recovery: set a new admin password and revoke every existing session. */
const resetPassword = async (username: string | undefined) => {
  const config = loadConfig(process.env, (path) => readFileSync(path, 'utf8'))
  if (config.auth.mode !== 'local') {
    throw new ConfigError('reset-password applies to local auth mode only')
  }
  if (!username) {
    throw new ConfigError('usage: rook-server reset-password <username>')
  }
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* openStore(join(config.dataDir, DB_FILE))
        const marker = yield* store.getMeta('instance_marker')
        const instanceId = yield* store.getMeta('instance_id')
        if (!marker || !instanceId) {
          return yield* Effect.fail(new SecretError('This data directory has not been initialized'))
        }
        const { root } = resolveRoot({
          dataDir: config.dataDir,
          explicit: config.secret,
          initialized: true,
        })
        const keys = deriveKeys(root)
        if (!markerMatches(keys, instanceId, marker)) {
          return yield* Effect.fail(
            new SecretError('The root secret does not match this data directory'),
          )
        }
        const password = yield* Effect.promise(() => readPassword('New password: '))
        const auth = openLocalAuth({
          dataDir: config.dataDir,
          authKey: keys.auth,
          baseURL: 'http://localhost',
          secureCookies: false,
        })
        yield* Effect.tryPromise({
          try: () => auth.resetPassword(username, password),
          catch: (e) => e,
        }).pipe(Effect.ensuring(Effect.sync(() => auth.close())))
      }),
    ),
  )
  process.stdout.write('Password updated. All existing sessions were revoked.\n')
}

const serve = async (development: boolean) => {
  const config = loadConfig(process.env, (path) => readFileSync(path, 'utf8'))
  const { engines } = await import('./engines')
  const running = await start({ config, engines, log: consoleLogger, development })
  consoleLogger(
    'info',
    `Rook listening on ${running.url} (auth mode: ${config.auth.mode}, data: ${config.dataDir})`,
  )
  if (running.rootSource === 'generated') {
    consoleLogger(
      'warn',
      `Generated a new root secret at ${join(config.dataDir, 'rook.secret')}. Back it up separately from the database.`,
    )
  }
  const tokenPath = running.localAuth?.setupTokenPath()
  if (tokenPath) {
    // A container's data path isn't a path on the operator's host. Log the
    // retrieval command, never the administrator bootstrap credential.
    const command =
      tokenPath === '/data/setup-token'
        ? 'docker compose exec rook cat /data/setup-token'
        : `cat -- '${tokenPath.replaceAll("'", String.raw`'\''`)}'`
    consoleLogger('info', `Setup pending. Read the one-time setup token: ${command}`)
  }
  let stopping = false
  const shutdown = (signal: string) => {
    if (stopping) {
      return
    }
    stopping = true
    consoleLogger('info', `${signal} received, shutting down`)
    running.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    )
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

const [command, ...args] = process.argv.slice(2)
if (command === 'reset-password') {
  resetPassword(args[0]).catch(fatal)
} else if (command === undefined || command === 'serve' || command === 'dev') {
  serve(command === 'dev').catch(fatal)
} else {
  fatal(
    new ConfigError(
      `unknown command "${command}" (expected: dev, serve, reset-password <username>)`,
    ),
  )
}
