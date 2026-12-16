import { EventFrame, eventsPath } from '@rook/api'
import { ByteSize, Cache, Effect, Layer, Schema, Stream } from 'effect'
import { HttpIncomingMessage, HttpRouter, HttpServerResponse } from 'effect/http'
import type { HttpServerRequest } from 'effect/http'
import { existsSync, statSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import { WEBHOOK_PATH } from './app'
import type { Rook } from './app'
import type { LocalAuth } from './auth'
import type { ServerConfig } from './config'
import type { Hub } from './hub'
import { errorResponse, makeGate, withSecurity } from './http-access'
import { apiRoutes } from './http-api'
import { avatarCache } from './avatars'

export interface HttpDeps {
  readonly config: ServerConfig
  readonly rook: Rook
  readonly hub: Hub
  /** Present in local auth mode only. */
  readonly localAuth?: LocalAuth
  /** SSE timings (tests shorten them). */
  readonly sse?: { keepaliveMs?: number; recheckMs?: number }
}

/** Bodiless answer for webhook deliveries: a rejection never explains itself. */
const quiet = (status: number) =>
  withSecurity(HttpServerResponse.empty({ status, headers: { 'cache-control': 'no-store' } }))

/** GitHub caps payloads at 25 MiB, but the events Rook reads are far smaller. */
export const MAX_WEBHOOK_BYTES = 1024 * 1024

const runPromise = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
}

/** SSE payloads go through the shared schema so the browser can decode them the same way. */
const encodeFrame = Schema.encodeSync(EventFrame)
const frame = (id: number, data: EventFrame) =>
  `id: ${id}\ndata: ${JSON.stringify(encodeFrame(data))}\n\n`

/**
 * Router layer for the whole application: the typed JSON API, the authenticated
 * event stream, a JSON 404 for other `/api/*` paths and the static SPA.
 */
export const makeRoutes = (deps: HttpDeps) => {
  const { config, rook, hub, localAuth } = deps
  const gate = makeGate(config, localAuth)
  const keepaliveMs = deps.sse?.keepaliveMs ?? 15_000
  const recheckMs = deps.sse?.recheckMs ?? 30_000

  const avatars = avatarCache(rook.deps.fetch ?? globalThis.fetch)
  const avatar = (request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      const access = yield* gate(request)
      if (!access.ok) {
        return errorResponse(access.status, access.message)
      }
      if (!access.identity) {
        return errorResponse(401, 'Sign in required')
      }
      const { id } = yield* HttpRouter.params
      if (
        !id ||
        !/^\d{1,16}$/.test(id) ||
        id.startsWith('0') ||
        !Number.isSafeInteger(Number(id))
      ) {
        return errorResponse(404, 'Avatar unavailable')
      }
      const image = yield* Cache.get(avatars, id)
      if (!image) {
        return errorResponse(404, 'Avatar unavailable')
      }
      return withSecurity(
        HttpServerResponse.uint8Array(image.bytes, {
          contentType: image.type,
          headers: { 'cache-control': 'private, max-age=3600, stale-while-revalidate=86400' },
        }),
      )
    })

  // ---- SSE ----
  const events = (request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      const access = yield* gate(request)
      if (!access.ok) {
        return errorResponse(access.status, access.message)
      }
      if (!access.identity) {
        return errorResponse(401, 'Sign in required')
      }
      const { store } = rook.deps
      const lastEventId = request.headers['last-event-id']
      const url = new URL(request.url, 'http://rook.invalid')
      const raw = lastEventId ?? url.searchParams.get('after') ?? '0'
      const requested = /^\d{1,15}$/.test(raw) ? Number(raw) : -1
      const controller = new AbortController()
      const encoder = new TextEncoder()

      async function* feed(): AsyncGenerator<Uint8Array> {
        let last = requested
        const cursor = await runPromise(store.cursor)
        const oldest = await runPromise(store.oldestEventId)
        yield encoder.encode('retry: 3000\n\n')
        if (requested < 0 || requested > cursor || (oldest > 0 && requested < oldest - 1)) {
          // Unknown or expired position: client must refetch snapshots.
          last = cursor
          yield encoder.encode(frame(cursor, { type: 'reset' }))
        }
        let checkedAt = Date.now()
        while (!controller.signal.aborted && !hub.closed.aborted) {
          if (Date.now() - checkedAt >= recheckMs) {
            checkedAt = Date.now()
            const current = await runPromise(gate(request))
            // Session expired or revoked, or proxy identity no longer valid: end the stream.
            if (!current.ok || !current.identity) {
              return
            }
          }
          const rows = await runPromise(store.eventsAfter(last, 500))
          if (rows.length > 0) {
            const latest = new Map<string, { id: number; data: EventFrame }>()
            for (const row of rows) {
              const review = row.kind !== 'snapshot' && row.reviewId ? row.reviewId : undefined
              latest.set(review ? `review:${review}` : 'snapshot', {
                id: row.id,
                data: review ? { type: 'review', id: review } : { type: 'snapshot' },
              })
            }
            const ordered = [...latest.values()].sort((a, b) => a.id - b.id)
            let text = ''
            for (const entry of ordered) {
              text += frame(entry.id, entry.data)
            }
            last = rows.at(-1)?.id ?? last
            // The id of the final event in the batch must be the max consumed id.
            if (ordered.at(-1)?.id !== last) {
              text += frame(last, { type: 'snapshot' })
            }
            yield encoder.encode(text)
            continue
          }
          const before = Date.now()
          await hub.wait(Math.max(1, Math.min(keepaliveMs, recheckMs)), controller.signal)
          if (Date.now() - before >= Math.min(keepaliveMs, recheckMs) - 5) {
            yield encoder.encode(': keepalive\n\n')
          }
        }
      }

      const stream = Stream.fromAsyncIterable(feed(), (error) => error).pipe(
        Stream.ensuring(Effect.sync(() => controller.abort())),
      )
      return withSecurity(
        HttpServerResponse.stream(stream, {
          contentType: 'text/event-stream',
          headers: {
            'cache-control': 'no-store, no-transform',
            'x-accel-buffering': 'no',
            connection: 'keep-alive',
          },
        }),
      )
    })

  // ---- webhook wake-ups ----
  // Deliberately outside the session, proxy identity and same-origin checks: the code host is
  // not a browser and never the proxy user. The HMAC signature over the raw body is the only
  // credential. A valid delivery only makes polling look sooner. Nothing else is exempt.
  const webhook = (request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      const length = Number(request.headers['content-length'] ?? '0')
      if (!Number.isFinite(length) || length > MAX_WEBHOOK_BYTES) {
        return quiet(413)
      }
      const body = yield* request.arrayBuffer.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_WEBHOOK_BYTES)),
        Effect.option,
      )
      if (body._tag === 'None') {
        return quiet(413)
      }
      const headers: Record<string, string | undefined> = {}
      for (const name of ['x-hub-signature-256', 'x-github-event', 'x-github-delivery']) {
        headers[name] = request.headers[name]
      }
      const status = yield* rook.receiveWebhook({ headers, body: new Uint8Array(body.value) })
      return quiet(status)
    }).pipe(Effect.catch(() => Effect.succeed(quiet(500))))

  /** Unknown API paths and methods: gate first, so a direct peer still sees 403. */
  const apiNotFound = (request: HttpServerRequest.HttpServerRequest) =>
    Effect.map(gate(request), (access) =>
      access.ok ? errorResponse(404, 'Not found') : errorResponse(access.status, access.message),
    )

  // ---- static SPA ----
  const root = resolve(config.webDist)
  const staticFile = (request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      const access = yield* gate(request)
      if (!access.ok) {
        return withSecurity(HttpServerResponse.text(access.message, { status: access.status }))
      }
      const url = new URL(request.url, 'http://rook.invalid')
      if (url.pathname.startsWith('/api/')) {
        return errorResponse(404, 'Not found')
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return errorResponse(405, 'Method not allowed')
      }
      const index = join(root, 'index.html')
      if (!existsSync(index)) {
        return withSecurity(
          HttpServerResponse.text('Rook web build not found. Run `pnpm build` and restart.', {
            status: 503,
          }),
        )
      }
      let path: string
      try {
        path = resolve(root, `.${decodeURIComponent(url.pathname)}`)
      } catch {
        return errorResponse(400, 'Bad path')
      }
      const inside = path === root || path.startsWith(root + sep)
      const isFile = inside && existsSync(path) && statSync(path).isFile()
      // Unknown extension-less paths are client routes; missing assets are 404s.
      if (!isFile && extname(url.pathname) !== '') {
        return errorResponse(404, 'Not found')
      }
      const target = isFile ? path : index
      const ext = extname(target)
      const immutable = isFile && url.pathname.startsWith('/assets/')
      const response = yield* HttpServerResponse.file(target, {
        contentType: CONTENT_TYPES[ext] ?? 'application/octet-stream',
        headers: {
          'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
        },
      })
      return withSecurity(response)
    }).pipe(Effect.catch(() => Effect.succeed(errorResponse(404, 'Not found'))))

  const rawRoutes = HttpRouter.addAll([
    HttpRouter.route('GET', eventsPath, events),
    HttpRouter.route('GET', '/api/avatars/:id', avatar),
    HttpRouter.route('POST', WEBHOOK_PATH, webhook),
    HttpRouter.route('*', '/api/*', apiNotFound),
    HttpRouter.route('*', '*', staticFile),
  ])

  return Layer.mergeAll(apiRoutes({ config, rook, localAuth, gate }), rawRoutes)
}
