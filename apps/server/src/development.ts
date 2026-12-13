// Loaded only for `dev`. Vite owns frontend transforms and HMR, never the
// application lifetime, GitHub poller, SQLite, or the `/api` request pipeline.
import { NodeHttpServer } from '@effect/platform-node'
import { Effect, Layer, Scope } from 'effect'
import { HttpRouter } from 'effect/http'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createServer as createVite } from 'vite'
import { projectRoot } from './config'
import type { ServerConfig } from './config'
import type { makeRoutes } from './http'

export async function listenDev(
  config: ServerConfig,
  routes: ReturnType<typeof makeRoutes>,
  scope: Scope.Scope,
) {
  const services = await Effect.runPromise(
    Layer.buildWithScope(NodeHttpServer.layerHttpServices, scope),
  )
  const handle = await Effect.runPromise(
    HttpRouter.toHttpEffect(routes).pipe(
      Effect.flatMap((app) => NodeHttpServer.makeHandler(app, { scope })),
      Scope.provide(scope),
      Effect.provide(services),
    ),
  )
  const root = join(projectRoot, 'apps/web')
  const server = createServer({ requestTimeout: 0, keepAliveTimeout: 65_000 })
  const vite = await createVite({
    root,
    configFile: join(root, 'vite.config.ts'),
    clearScreen: false,
    server: {
      middlewareMode: true,
      ws: { server },
      cors: false,
      fs: {
        strict: true,
        // Unlike Vite's normal workspace-wide allowlist, don't serve `.rook`,
        // server sources or operators' local secrets via /@fs/.
        allow: [
          root,
          join(projectRoot, 'node_modules'),
          join(projectRoot, 'packages/api/src'),
          join(projectRoot, 'packages/core/src'),
        ],
        deny: [
          '.env',
          '.env.*',
          '*.{crt,pem,key,secret,sqlite,sqlite-*,db,db-*}',
          '**/.git/**',
          '**/.rook/**',
          '**/setup-token',
          `${config.dataDir}/**`,
        ],
      },
    },
  })
  const shutdown = async () => {
    const closed = new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
    server.closeAllConnections()
    await Promise.all([vite.close(), closed])
  }
  await Effect.runPromise(Scope.addFinalizer(scope, Effect.promise(shutdown)))
  server.on('request', (req, res) => {
    if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host ?? '')) {
      res.writeHead(403).end()
      return
    }
    const path = req.url?.split('?', 1)[0] ?? ''
    if (path === '/api' || path.startsWith('/api/')) {
      handle(req, res)
      return
    }
    vite.middlewares(req, res, () => res.writeHead(404).end())
  })
  const ready = once(server, 'listening')
  server.listen(config.port, config.host)
  await ready
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('No HTTP address for development server')
  }
  return address.port
}
