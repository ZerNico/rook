import { SqliteClient } from '@effect/sql-sqlite-node'
import { migrate } from 'drizzle-orm/effect-sqlite-node/migrator'
import { Effect, Exit, Layer } from 'effect'
import { cpSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { commands, hostActions, meta } from './db/schema'
import { makeStore, migrationsFolder, openStore } from './db/store'
import { pr, removeDir, tempDir } from './testing'

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    removeDir(dir)
  }
})

const withStore = <A, E>(
  file: string,
  f: (store: Effect.Success<ReturnType<typeof openStore>>) => Effect.Effect<A, E>,
) => Effect.runPromise(Effect.scoped(openStore(file).pipe(Effect.flatMap(f))))

describe('store', () => {
  it('applies reviewed migrations idempotently and enables WAL', async () => {
    const dir = tempDir()
    dirs.push(dir)
    const file = join(dir, 'rook.sqlite')
    await withStore(file, (store) => store.setMeta('k', 'v'))
    expect(await withStore(file, (store) => store.getMeta('k'))).toBe('v')
    const db = new DatabaseSync(file, { readOnly: true })
    expect(db.prepare('pragma journal_mode').get()).toEqual({ journal_mode: 'wal' })
    const tables = db
      .prepare("select name from sqlite_master where type = 'table' order by name")
      .all()
      .map((r) => r.name)
    expect(tables).toEqual(
      expect.arrayContaining([
        'commands',
        'events',
        'meta',
        'providers',
        'repositories',
        'reviews',
      ]),
    )
    db.close()
  })

  it('rolls back a failed transaction completely', async () => {
    const dir = tempDir()
    dirs.push(dir)
    const file = join(dir, 'rook.sqlite')
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        openStore(file).pipe(
          Effect.flatMap((store) =>
            store.db.transaction((tx) =>
              Effect.gen(function* () {
                yield* tx.insert(meta).values({ key: 'partial', value: 'x' })
                return yield* Effect.fail(new Error('boom'))
              }),
            ),
          ),
        ),
      ),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    expect(await withStore(file, (store) => store.getMeta('partial'))).toBeUndefined()
  })

  it('deduplicates automatic run keys and returns numeric cursors', async () => {
    const dir = tempDir()
    dirs.push(dir)
    const file = join(dir, 'rook.sqlite')
    const row = {
      repositoryId: '1',
      repo: 'example/widgets',
      number: 1,
      pr: pr(1, 2),
      headSha: pr(1, 2).headSha,
      baseSha: pr(1, 2).baseSha,
      preview: true,
      trigger: 'automatic' as const,
      providerId: 'p',
      model: 'm',
      runKey: 'k1',
    }
    const [first, second, cursor] = await withStore(file, (store) =>
      Effect.all([
        store.insertReview({ ...row, id: 'a' }),
        store.insertReview({ ...row, id: 'b' }),
        store.cursor,
      ]),
    )
    expect(first?.id).toBe('a')
    expect(second).toBeUndefined()
    expect(typeof cursor).toBe('number')
    expect(cursor).toBeGreaterThan(0)
  })
})

describe('provider limit migration', () => {
  it('adds unset limit columns to existing providers and keeps their data', async () => {
    const dir = tempDir()
    dirs.push(dir)
    const file = join(dir, 'rook.sqlite')
    // A database created by the first release: only the initial migration applied.
    const legacy = join(dir, 'legacy-migrations')
    cpSync(join(migrationsFolder, '20261213014203_init'), join(legacy, '20261213014203_init'), {
      recursive: true,
    })
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(SqliteClient.layer({ filename: file }))
          const store = yield* makeStore.pipe(Effect.provide(context))
          yield* migrate(store.db, { migrationsFolder: legacy })
        }),
      ),
    )
    const raw = new DatabaseSync(file)
    raw
      .prepare(
        "insert into providers (id, name, base_url, model, api_key_sealed, created_at) values ('p', 'Old', 'http://127.0.0.1:9/v1', 'm', 'sealed', '2026-01-01T00:00:00.000Z')",
      )
      .run()
    raw.close()

    const [rows, dto] = await withStore(file, (store) =>
      Effect.map(store.providers, (all) => [all, all.map(store.toProvider)] as const),
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: 'p',
      name: 'Old',
      apiKeySealed: 'sealed',
      contextWindowTokens: null,
      maxInputTokens: null,
      maxOutputTokens: null,
      detectedContextWindowTokens: null,
      detectedMaxInputTokens: null,
      detectedMaxOutputTokens: null,
    })
    expect(dto).toEqual([
      { id: 'p', name: 'Old', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', hasKey: true },
    ])
    // Re-opening applies nothing twice.
    expect(await withStore(file, (store) => store.providers)).toHaveLength(1)
  })

  it('only writes detected limits for the exact profile that was asked', async () => {
    const dir = tempDir()
    dirs.push(dir)
    const file = join(dir, 'rook.sqlite')
    const base = {
      id: 'p',
      name: 'P',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'm',
      apiKeySealed: 'k1',
      createdAt: '2026-01-01T00:00:00.000Z',
    }
    const results = await withStore(file, (store) =>
      Effect.gen(function* () {
        yield* store.upsertProvider(base)
        const wrongModel = yield* store.saveDetectedLimits(
          { ...base, model: 'other' },
          { contextWindowTokens: 9000 },
        )
        const wrongKey = yield* store.saveDetectedLimits(
          { ...base, apiKeySealed: null },
          { contextWindowTokens: 9000 },
        )
        const afterMismatch = yield* store.provider('p')
        const matched = yield* store.saveDetectedLimits(base, { contextWindowTokens: 9000 })
        // A plain edit keeps detections; an endpoint change resets them.
        yield* store.upsertProvider({ ...base, name: 'Renamed', maxOutputTokens: 512 })
        const kept = yield* store.provider('p')
        yield* store.upsertProvider({ ...base, baseUrl: 'http://127.0.0.1:9/v2' }, true)
        const reset = yield* store.provider('p')
        return { wrongModel, wrongKey, afterMismatch, matched, kept, reset }
      }),
    )
    expect(results.wrongModel).toBe(false)
    expect(results.wrongKey).toBe(false)
    expect(results.afterMismatch?.detectedContextWindowTokens).toBeNull()
    expect(results.matched).toBe(true)
    expect(results.kept).toMatchObject({ detectedContextWindowTokens: 9000, maxOutputTokens: 512 })
    expect(results.reset).toMatchObject({
      detectedContextWindowTokens: null,
      maxOutputTokens: null,
    })
  })
})

describe('command migration', () => {
  it('keeps earlier command rows as processed reviews, adds no replies and turns on thread resolution', async () => {
    const dir = tempDir()
    dirs.push(dir)
    const file = join(dir, 'rook.sqlite')
    // A database from before commands had kinds: every migration up to skip rules.
    const legacy = join(dir, 'legacy-migrations')
    const { readdirSync } = await import('node:fs')
    for (const name of readdirSync(migrationsFolder).filter(
      (n) => n <= '20261216214433_skip_rules',
    )) {
      cpSync(join(migrationsFolder, name), join(legacy, name), { recursive: true })
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(SqliteClient.layer({ filename: file }))
          const store = yield* makeStore.pipe(Effect.provide(context))
          yield* migrate(store.db, { migrationsFolder: legacy })
        }),
      ),
    )
    const raw = new DatabaseSync(file)
    raw
      .prepare(
        "insert into commands (id, repository_id, number, created_at, review_id) values ('c1', '101', 5, '2026-12-01T00:00:00.000Z', 'r1')",
      )
      .run()
    raw
      .prepare(
        "insert into repositories (id, full_name, installation_id, enabled, publish) values ('101', 'example/widgets', 7, 1, 1)",
      )
      .run()
    raw.close()
    for (let boot = 0; boot < 2; boot++) {
      const [rows, actions, paused, repos] = await withStore(file, (store) =>
        Effect.all([
          store.db.select().from(commands),
          store.db.select().from(hostActions),
          store.paused('101', 5),
          store.repositories,
        ]),
      )
      // Existing publishing repositories resolve verified threads unless turned off.
      expect(repos).toEqual([
        { id: '101', fullName: 'example/widgets', installationId: 7, enabled: true, publish: true },
      ])
      expect(rows).toEqual([
        {
          id: 'c1',
          repositoryId: '101',
          number: 5,
          createdAt: '2026-12-01T00:00:00.000Z',
          reviewId: 'r1',
          kind: 'review',
          actorId: null,
          outcome: null,
        },
      ])
      expect(actions).toEqual([])
      expect(paused).toBe(false)
    }
  })
})

describe('conversation migration', () => {
  it('keeps earlier reviews and repositories, answers in threads by default and saves nothing', async () => {
    const dir = tempDir()
    dirs.push(dir)
    const file = join(dir, 'rook.sqlite')
    // A database from before answers in threads: every migration up to resolving threads.
    const legacy = join(dir, 'legacy-migrations')
    const { readdirSync } = await import('node:fs')
    for (const name of readdirSync(migrationsFolder).filter(
      (n) => n <= '20261217235433_resolve_addressed',
    )) {
      cpSync(join(migrationsFolder, name), join(legacy, name), { recursive: true })
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(SqliteClient.layer({ filename: file }))
          const store = yield* makeStore.pipe(Effect.provide(context))
          yield* migrate(store.db, { migrationsFolder: legacy })
        }),
      ),
    )
    const raw = new DatabaseSync(file)
    raw
      .prepare(
        "insert into repositories (id, full_name, installation_id, enabled, publish) values ('101', 'example/widgets', 7, 1, 1)",
      )
      .run()
    raw
      .prepare(
        `insert into reviews (id, repository_id, repo, number, pr, head_sha, base_sha, phase, preview, trigger, provider_id, model, created_at, updated_at) values ('r1', '101', 'example/widgets', 5, '{"number":5,"title":"t","author":"a","draft":false,"base":"main","head":"f","headSha":"${'2'.repeat(40)}","baseSha":"${'1'.repeat(40)}","fork":false,"url":"u"}', '${'2'.repeat(40)}', '${'1'.repeat(40)}', 'completed', 0, 'automatic', 'p', 'm', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      )
      .run()
    raw.close()
    for (let boot = 0; boot < 2; boot++) {
      const [repos, review, learned, replies] = await withStore(file, (store) =>
        Effect.all([
          store.repositories,
          store.reviewDetail('r1'),
          store.learnings('101'),
          store.replyActivity('101', Date.now()),
        ]),
      )
      // Absent means on, and approval stays off, like CodeRabbit.
      expect(repos).toEqual([
        { id: '101', fullName: 'example/widgets', installationId: 7, enabled: true, publish: true },
      ])
      expect(review?.learnings).toBeUndefined()
      expect(review?.phase).toBe('completed')
      expect(learned).toEqual([])
      expect(replies.items).toEqual([])
    }
  })
})
