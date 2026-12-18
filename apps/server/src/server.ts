import { NodeHttpServer } from '@effect/platform-node'
import { Cause, Context, Effect, Exit, Fiber, Layer, Scope } from 'effect'
import { HttpRouter, HttpServer } from 'effect/http'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { makeRook, safeMessage } from './app'
import type { Logger, Rook } from './app'
import { openLocalAuth } from './auth'
import type { LocalAuth } from './auth'
import type { ServerConfig } from './config'
import { openStore } from './db/store'
import type { Store } from './db/store'
import { Hub } from './hub'
import { makeRoutes } from './http'
import type { HttpDeps } from './http'
import type { Fetcher } from './model-metadata'
import type { Engines } from './ports'
import { deriveKeys, markerMatches, instanceMarker, resolveRoot, SecretError } from './secret'
import type { RootSource } from './secret'

export const DB_FILE = 'rook.sqlite'

export interface Running {
  readonly url: string
  readonly port: number
  readonly rook: Rook
  readonly store: Store
  readonly hub: Hub
  readonly localAuth?: LocalAuth
  readonly rootSource: RootSource
  stop(): Promise<void>
}

export interface StartOptions {
  readonly config: ServerConfig
  readonly engines: Engines
  /** Explicit CLI switch; production never imports the development server. */
  readonly development?: boolean
  readonly log?: Logger
  /** Disable background loops (tests drive them explicitly). */
  readonly worker?: boolean
  readonly poller?: boolean
  readonly sse?: HttpDeps['sse']
  /** Provider metadata requests; defaults to the global fetch. Tests inject a stub. */
  readonly fetch?: Fetcher
}

export const consoleLogger: Logger = (level, message) => {
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${message}`
  ;(level === 'error' ? process.stderr : process.stdout).write(`${line}\n`)
}

/**
 * Open storage, validate the root secret against the instance marker, and
 * build the application. Fails before serving or starting workers when the
 * key is missing, malformed or mismatched.
 */
export const boot = (
  config: ServerConfig,
  engines: Engines,
  log: Logger,
  hub: Hub,
  fetcher?: Fetcher,
  development = false,
) =>
  Effect.gen(function* () {
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 })
    const store = yield* openStore(join(config.dataDir, DB_FILE))
    // SQLite creates -wal/-shm files with the main file's mode.
    chmodSync(join(config.dataDir, DB_FILE), 0o600)
    const marker = yield* store.getMeta('instance_marker')
    const instanceId = yield* store.getMeta('instance_id')
    const initialized = marker !== undefined && instanceId !== undefined
    const { root, source } = yield* Effect.try({
      try: () => resolveRoot({ dataDir: config.dataDir, explicit: config.secret, initialized }),
      catch: (error) =>
        error instanceof SecretError ? error : new SecretError(safeMessage(error)),
    })
    const keys = deriveKeys(root)
    root.fill(0)
    if (initialized) {
      if (!markerMatches(keys, instanceId, marker)) {
        return yield* Effect.fail(
          new SecretError(
            'The root secret does not match this data directory. Restore the secret that was used when this instance was created (rook.secret backup, ROOK_SECRET_FILE or ROOK_SECRET). Rook will not start with a different key.',
          ),
        )
      }
    } else {
      const id = randomUUID()
      yield* store.setMeta('instance_id', id)
      yield* store.setMeta('instance_marker', instanceMarker(keys, id))
    }
    const localAuth =
      config.auth.mode === 'local'
        ? openLocalAuth({
            dataDir: config.dataDir,
            authKey: keys.auth,
            baseURL:
              config.origins[0] ??
              `http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${config.port || 3000}`,
            secureCookies: config.secureCookies,
          })
        : undefined
    const rook = makeRook({
      config,
      store,
      keys,
      engines,
      hub,
      log,
      ...(fetcher ? { fetch: fetcher } : null),
    })
    const recovered = yield* rook.recover(development)
    if (recovered > 0) {
      log('info', `recovered ${recovered} interrupted review(s)`)
    }
    return { store, rook, localAuth, rootSource: source }
  })

const workerLoop = (rook: Rook, hub: Hub, log: Logger) =>
  Effect.gen(function* () {
    const controller = new AbortController()
    yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()))
    while (true) {
      const ran = yield* rook.runNext.pipe(
        Effect.catchCause((cause) => {
          log('error', `worker error: ${safeMessage(Cause.squash(cause))}`)
          return Effect.succeed(false)
        }),
      )
      if (!ran) {
        yield* Effect.promise(() => hub.wait(5000, controller.signal))
      }
    }
  })

/** Answers in review threads run beside reviews, one at a time, so a long review never holds them up. */
const replyLoop = (rook: Rook, hub: Hub, log: Logger) =>
  Effect.gen(function* () {
    while (!hub.closed.aborted) {
      const ran = yield* rook.runNextReply.pipe(
        Effect.catchCause(() => {
          log('warn', 'Could not answer a reply in a review thread. Will try the next one.')
          return Effect.succeed(false)
        }),
      )
      if (!ran) {
        yield* Effect.promise(() => hub.wait(5000, hub.closed))
      }
    }
  })

const progressLoop = (rook: Rook, hub: Hub, log: Logger) =>
  Effect.gen(function* () {
    while (!hub.closed.aborted) {
      yield* rook.flushProgress().pipe(
        Effect.catchCause(() => {
          log('warn', 'Could not sync review progress. Retrying.')
          return Effect.void
        }),
      )
      // Rook's replies and thread changes run beside progress, never inside a review.
      yield* rook.flushActions().pipe(
        Effect.catchCause(() => {
          log('warn', 'Could not finish replies on GitHub. Retrying.')
          return Effect.void
        }),
      )
      yield* Effect.promise(() => hub.wait(5000, hub.closed))
      // Bound SQLite wakeups even if a reviewer is emitting a burst of tool events.
      yield* Effect.sleep(250)
    }
  })

const pollLoop = (rook: Rook, intervalMs: number, log: Logger) =>
  Effect.gen(function* () {
    while (true) {
      const jitter = Math.floor(Math.random() * intervalMs * 0.2)
      yield* Effect.sleep(intervalMs + jitter)
      yield* rook.pollOnce.pipe(
        Effect.catchCause((cause) => {
          log('warn', `polling error: ${safeMessage(Cause.squash(cause))}`)
          return Effect.void
        }),
      )
    }
  })

async function listenProduction(
  config: ServerConfig,
  routes: ReturnType<typeof makeRoutes>,
  scope: Scope.Scope,
) {
  const layer = HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
    Layer.provideMerge(
      NodeHttpServer.layer(() => createServer({ requestTimeout: 0, keepAliveTimeout: 65_000 }), {
        port: config.port,
        host: config.host,
      }),
    ),
  )
  const context = await Effect.runPromise(Layer.buildWithScope(layer, scope))
  const { address } = Context.get(context, HttpServer.HttpServer)
  return address._tag === 'UnixPathAddress' ? 0 : address.port
}

export const start = async (options: StartOptions): Promise<Running> => {
  if (
    options.development &&
    (!['127.0.0.1', 'localhost', '::1'].includes(options.config.host) ||
      options.config.auth.mode !== 'local')
  ) {
    throw new Error(
      'Development requires loopback and local authentication. For proxy or remote use, run pnpm build and pnpm start.',
    )
  }
  const log = options.log ?? consoleLogger
  const hub = new Hub()
  const scope = Scope.makeUnsafe()
  const close = () => Effect.runPromise(Scope.close(scope, Exit.void))
  try {
    const { store, rook, localAuth, rootSource } = await Effect.runPromise(
      boot(options.config, options.engines, log, hub, options.fetch, options.development).pipe(
        Scope.provide(scope),
      ),
    )
    if (localAuth) {
      await Effect.runPromise(
        Scope.addFinalizer(
          scope,
          Effect.sync(() => localAuth.close()),
        ),
      )
    }
    const routes = makeRoutes({
      config: options.config,
      rook,
      hub,
      ...(localAuth ? { localAuth } : null),
      ...(options.sse ? { sse: options.sse } : null),
    })
    const listen = options.development
      ? (await import('./development')).listenDev
      : listenProduction
    const port = await listen(options.config, routes, scope)
    const host = options.config.host.includes(':')
      ? `[${options.config.host}]`
      : options.config.host
    const fibers: Array<Fiber.Fiber<unknown, unknown>> = []
    if (options.worker !== false) {
      fibers.push(
        Effect.runFork(progressLoop(rook, hub, log)),
        Effect.runFork(replyLoop(rook, hub, log)),
        Effect.runFork(workerLoop(rook, hub, log).pipe(Scope.provide(scope))),
      )
    }
    if (options.poller !== false) {
      fibers.push(Effect.runFork(pollLoop(rook, options.config.pollIntervalMs, log)))
    }
    return {
      url: `http://${host}:${port}`,
      port,
      rook,
      store,
      hub,
      ...(localAuth ? { localAuth } : null),
      rootSource,
      async stop() {
        hub.shutdown()
        // Interrupting the worker aborts in-flight work without recording a
        // terminal state; startup recovery requeues it.
        await Promise.all(fibers.map((fiber) => Effect.runPromise(Fiber.interrupt(fiber))))
        await close()
      },
    }
  } catch (error) {
    await close().catch(() => undefined)
    throw error
  }
}
