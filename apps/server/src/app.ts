import { progressPump } from './host-progress'
import { isGithubLogin, modelLimitsError, publishableGap, webhookReachable } from '@rook/core'
import type {
  AutoContinue,
  ModelLimits,
  OpenPullRequest,
  Phase,
  Progress,
  Provider,
  ProviderCheck,
  PullRequest,
  Publication,
  Repository,
  RepositoryDefaults,
  ReviewSettings,
  Snapshot,
  Status,
  WebhookRequest,
} from '@rook/core'
import { Cause, Data, Effect } from 'effect'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import {
  MAX_PUBLICATION_BYTES,
  MAX_PUBLICATION_PASSES,
  planDigest,
  publishable,
  seriesPublication,
} from './publication'
import type { ServerConfig } from './config'
import {
  MAX_CHECKPOINT_JSON,
  TERMINAL_PHASES,
  REVIEW_SETTINGS_KEY,
  continuable,
  continuationOf,
  detectedLimits,
  hasLimits,
  manualLimits,
} from './db/store'
import type { Continuation, SeriesProgress } from './db/schema'
import type { ProviderRow, ReviewRow, Store } from './db/store'
import type { Hub } from './hub'
import { discoverModelLimits } from './model-metadata'
import type { Fetcher } from './model-metadata'
import type { Engines, ModelConfig } from './ports'
import type { HostIdentity, HostConfig, HostDriver } from './hosts'
import { connectionKey, credentialKey, githubInstance, ownsRepository, sameInstance } from './hosts'
import {
  adaptiveKeys,
  automaticRules,
  branchMatcher,
  normalizeBaseUrl,
  pathFiltersError,
  skippedBy,
  skipRulesError,
} from '@rook/reviewer'
import type { ReviewCheckpoint } from '@rook/reviewer'
import { open, seal } from './secret'
import type { Keys } from './secret'
import { decodeStored, effectiveLimits, resolveSettings, validatePatch } from './settings'

export class HttpError extends Data.TaggedError('HttpError')<{ status: number; message: string }> {}

export const fail = (status: number, message: string) =>
  Effect.fail(new HttpError({ status, message }))

export type Identity = { username: string }

export type Logger = (level: 'info' | 'warn' | 'error', message: string) => void

const MAX_ERROR = 500

const uniqueTrimmed = (list: Array<string>) => [...new Set(list.map((item) => item.trim()))]

/** The description only gates automatic reviews. Never store it or send it to the browser. */
const withoutDescription = (pr: OpenPullRequest): PullRequest => {
  const { description: _description, ...rest } = pr
  return rest
}

/** Error text safe to store and show: bounded, with known secrets removed. */
export const safeMessage = (
  error: unknown,
  secrets: ReadonlyArray<string | undefined> = [],
): string => {
  let text =
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unexpected error'
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      text = text.split(secret).join('[redacted]')
    }
  }
  // Defensive: strip anything that looks like a PEM block or bearer token.
  text = text
    .replaceAll(/-----BEGIN [^-]+-----[\s\S]*?(-----END [^-]+-----|$)/g, '[redacted]')
    .replaceAll(/\b(gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,})\b/g, '[redacted]')
  return text.length > MAX_ERROR ? `${text.slice(0, MAX_ERROR)}…` : text
}

const MAX_ATTEMPTS = 3
/** Accepted total token budget for automatic continuation (matches the API contract). */
const MIN_TOTAL_TOKENS = 1000
const MAX_TOTAL_TOKENS = 20_000_000
const invalidAllowance = (max?: number) =>
  max !== undefined &&
  (!Number.isSafeInteger(max) || max < MIN_TOTAL_TOKENS || max > MAX_TOTAL_TOKENS)
const allowanceError = `maxTotalTokens must be an integer between ${MIN_TOTAL_TOKENS} and ${MAX_TOTAL_TOKENS}`
/** Automatic chains never exceed this many passes, whatever budget is left. */
export const MAX_AUTO_PASSES = 32
/** Smallest per-pass token budget worth starting; equals the lowest accepted maxTokens setting. */
const MIN_PASS_TOKENS = 1000

/**
 * Budget status after a successful pass of an automatic chain (pure policy). Continues only when
 * the pass left a resumable cursor, made real file or line progress, reported nonzero usage and
 * enough budget and passes remain. Spend is cumulative across the chain.
 */
export const autoContinueAfter = (input: {
  auto: AutoContinue
  usage: { inputTokens: number | null; outputTokens: number | null }
  complete: boolean
  cancelled: boolean
  pass: number
  resumable: boolean
  before: { completedFiles: number; reviewedLines: number }
  after: { completedFiles: number; reviewedLines: number } | undefined
}): AutoContinue => {
  const { auto, usage } = input
  const spent =
    usage.inputTokens === null || usage.outputTokens === null || auto.usedTokens === null
      ? null
      : usage.inputTokens + usage.outputTokens
  if (spent === null || auto.usedTokens === null) {
    return { ...auto, usedTokens: null, status: 'unknown' }
  }
  const usedTokens = auto.usedTokens + spent
  const at = (status: AutoContinue['status']): AutoContinue => ({ ...auto, usedTokens, status })
  if (input.complete) {
    return at('complete')
  }
  if (input.cancelled) {
    return at('stopped')
  }
  if (spent === 0) {
    // A pass that reports no usage cannot be told apart from one that did not report it.
    return { ...auto, usedTokens: null, status: 'unknown' }
  }
  const progressed =
    input.after !== undefined &&
    (input.after.completedFiles > input.before.completedFiles ||
      input.after.reviewedLines > input.before.reviewedLines)
  if (!input.resumable || !progressed) {
    return at('stalled')
  }
  if (auto.maxTotalTokens - usedTokens < MIN_PASS_TOKENS || input.pass >= MAX_AUTO_PASSES) {
    return at('limit')
  }
  return at('active')
}
/** Where a code host delivers webhook wake-ups. Outside session auth, inside HMAC checks. */
export const WEBHOOK_PATH = '/api/github/webhook'
const CHECKS_RECHECK_MS = 60_000
const MAX_REMEMBERED_DELIVERIES = 1024
const REGISTRATION_TTL_MS = 60 * 60_000

/**
 * The address the browser used for this request, after the same-origin check accepted it.
 * Only an origin GitHub can reach (HTTPS, not loopback) may receive deliveries.
 */
export const publicOrigin = (
  origin: string | undefined,
): { ok: true; origin: string; reachable: boolean } | { ok: false; message: string } => {
  let url: URL
  try {
    url = new URL(origin ?? '')
  } catch {
    return {
      ok: false,
      message: 'Rook couldn’t tell its own address. Reload the page and try again.',
    }
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== origin) {
    return {
      ok: false,
      message: 'Rook couldn’t tell its own address. Reload the page and try again.',
    }
  }
  return {
    ok: true,
    origin: url.origin,
    reachable: webhookReachable(url.origin),
  }
}

const webhookKey = (host: HostIdentity) => `webhook:${connectionKey(host)}`

const RUN_TIMEOUT_MS = 75 * 60_000
const SNAPSHOT_LIMIT = 200

export interface RookDeps {
  readonly config: ServerConfig
  readonly store: Store
  readonly keys: Keys
  readonly engines: Engines
  readonly hub: Hub
  readonly log: Logger
  /** Used only for provider metadata discovery; tests inject a stub, never the network. */
  readonly fetch?: Fetcher
}

const identity = {
  provider: (id: string) => `provider:${id}:apiKey`,
}

const isHttpUrl = (value: string) => {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
  } catch {
    return false
  }
}

/** The route a profile belongs to: same normalized endpoint and exact model id. */
const endpointOf = (raw: string) => {
  try {
    return normalizeBaseUrl(raw)
  } catch {
    return raw
  }
}
const sameProfile = (existing: ProviderRow, baseUrl: string, model: string) =>
  endpointOf(existing.baseUrl) === endpointOf(baseUrl) && existing.model === model

const originOf = (baseUrl: string) => {
  try {
    return new URL(baseUrl).origin
  } catch {
    return baseUrl
  }
}

/**
 * Why a stored checkpoint may not be resumed under today's provider and filters, if so. Checked
 * when continuing and again when the pass starts, before any code is sent to the provider.
 */
const scopeProblem = (
  parent: ReviewRow,
  continuation: Continuation,
  provider: ProviderRow | undefined,
  repo: Repository,
) => {
  if (!provider) {
    return 'The provider for this review was removed'
  }
  if (
    provider.id !== parent.providerId ||
    provider.model !== continuation.model ||
    originOf(provider.baseUrl) !== continuation.origin
  ) {
    return 'The provider changed after the earlier pass. Start a new review instead.'
  }
  const filters = repo.pathFilters ?? []
  if (
    filters.length !== continuation.pathFilters.length ||
    filters.some((filter, index) => filter !== continuation.pathFilters[index])
  ) {
    return 'The path filters changed after the earlier pass. Start a new review instead.'
  }
  return undefined
}

/**
 * Series bookkeeping to store with a finished pass. Counters are the reviewer's cumulative
 * progress including this pass. A root run only joins a series when it can be continued; its
 * descendants always belong to one. A checkpoint that is oversized or not continuable is dropped.
 */
const seriesUpdate = (
  current: SeriesProgress | null,
  checkpoint: ReviewCheckpoint | undefined,
  complete: boolean,
  scope: Omit<Continuation, 'checkpoint'>,
): Partial<Pick<ReviewRow, 'series' | 'continuation'>> => {
  if (!checkpoint) {
    return {}
  }
  const resumable =
    !complete && checkpoint.canContinue && JSON.stringify(checkpoint).length <= MAX_CHECKPOINT_JSON
  if (!resumable && !current) {
    return {}
  }
  return {
    series: {
      pass: current?.pass ?? 1,
      priorFindings: current?.priorFindings ?? 0,
      completedFiles: checkpoint.completedFiles,
      totalFiles: checkpoint.totalFiles,
      reviewedLines: checkpoint.reviewedLines,
    },
    ...(resumable ? { continuation: { ...scope, checkpoint } } : null),
  }
}

/** Only automatic/command runs on enabled repositories with publishing on may publish. */
const mayPublish = (row: ReviewRow, repo: Repository | undefined): repo is Repository =>
  !row.preview &&
  row.trigger !== 'manual' &&
  // A continuation is a private preview by construction; this guard never relies on the flag alone.
  row.parentId === null &&
  !row.cancelRequested &&
  repo?.enabled === true &&
  repo.publish === true

export const makeRook = (deps: RookDeps) => {
  const { store, keys, engines, hub, log } = deps
  const notify = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.tap(effect, () => Effect.sync(() => hub.notify()))
  const dbFail = (error: unknown) => {
    log('error', `database error: ${safeMessage(error)}`)
    return new HttpError({ status: 500, message: 'Internal error' })
  }
  const q = <A, E>(effect: Effect.Effect<A, E>) => Effect.mapError(effect, dbFail)

  // ---- credentials ----
  const driverFor = (host: HostIdentity) =>
    engines.hosts.find((driver) => sameInstance(driver, host))
  const hostConfig = Effect.gen(function* () {
    const row = yield* q(store.hostConnection)
    if (!row) {
      return undefined
    }
    const driver = driverFor(row)
    if (!driver) {
      return yield* fail(409, 'The connected code host is not configured')
    }
    const credential = yield* Effect.try({
      try: () => open(keys.credentials, credentialKey(row), row.credentialSealed),
      catch: (error) => new HttpError({ status: 500, message: safeMessage(error) }),
    })
    return { driver, provider: row.provider, origin: row.origin, account: row.account, credential }
  })
  const flushProgress = progressPump(store, hostConfig, log)
  const requireHost = hostConfig.pipe(
    Effect.flatMap((config) =>
      config ? Effect.succeed(config) : fail(409, 'Connect a code host first'),
    ),
  )

  const providerRow = (providerId: string) =>
    q(store.provider(providerId)).pipe(
      Effect.flatMap((row) => (row ? Effect.succeed(row) : fail(404, 'Provider not found'))),
    )

  /** Decrypted endpoint, key and limit profile (overrides plus what the endpoint reported). */
  const configOf = (row: ProviderRow) =>
    Effect.try({
      try: (): ModelConfig => {
        const detected = detectedLimits(row)
        return {
          baseUrl: row.baseUrl,
          model: row.model,
          ...(row.apiKeySealed
            ? { apiKey: open(keys.credentials, identity.provider(row.id), row.apiKeySealed) }
            : null),
          ...manualLimits(row),
          ...(hasLimits(detected) ? { detectedLimits: detected } : null),
        }
      },
      catch: (error) => new HttpError({ status: 500, message: safeMessage(error) }),
    })

  const modelConfig = (providerId: string) => providerRow(providerId).pipe(Effect.flatMap(configOf))

  const hostRequest = <A>(
    label: string,
    f: () => Promise<A>,
    secrets: ReadonlyArray<string | undefined> = [],
  ) =>
    Effect.tryPromise({
      try: f,
      catch: (error) => {
        const message = safeMessage(error, secrets)
        log('warn', `${label} failed: ${message}`)
        return new HttpError({ status: 502, message: `Code host request failed: ${message}` })
      },
    })

  // ---- read models ----
  const status = (
    who: Identity | undefined,
    setupPending: boolean,
  ): Effect.Effect<Status, HttpError> =>
    Effect.gen(function* () {
      const mode = deps.config.auth.mode
      if (!who) {
        return { auth: setupPending ? 'setup' : 'anonymous', mode }
      }
      const app = yield* q(store.hostConnection)
      const hook = app ? yield* q(store.hostWebhook(app)) : undefined
      const checksDenied = app ? yield* q(store.checksDenied(app)) : false
      if (checksDenied) {
        recheckChecks()
      }
      return {
        auth: 'authenticated',
        username: who.username,
        mode,
        ...(app
          ? {
              host: {
                provider: app.provider,
                origin: app.origin,
                account: app.account,
                slug: app.slug,
                ...(hook
                  ? {
                      webhook: {
                        url: hook.url,
                        ...(hook.deliveredAt ? { lastDeliveryAt: hook.deliveredAt } : null),
                      },
                    }
                  : null),
                ...(checksDenied ? { checksDenied: true } : null),
              },
            }
          : null),
        ...(app && sameInstance(app, githubInstance)
          ? { github: { appId: app.account, slug: app.slug } }
          : null),
      }
    })

  const snapshot: Effect.Effect<Snapshot, HttpError> = q(store.snapshot(SNAPSHOT_LIMIT)).pipe(
    Effect.map((snap) => ({ ...snap, providers: snap.providers.map(store.toProvider) })),
  )

  const review = (id: string) =>
    q(store.reviewDetail(id)).pipe(
      Effect.flatMap((r) => (r ? Effect.succeed(r) : fail(404, 'Review not found'))),
    )

  // Preview and one-time publication always build the same plan from saved
  // server data. Never accept findings, Markdown or a GitHub target from HTTP.
  const publicationPlan = (id: string) =>
    Effect.gen(function* () {
      const selected = yield* review(id)
      if (!selected.result) {
        return yield* fail(409, 'This review has no result yet')
      }
      const row = yield* q(store.reviewRow(id))
      if (!row) {
        return yield* fail(404, 'Review not found')
      }
      if (
        selected.result.complete &&
        (row.parentId || row.series) &&
        (!row.parentId || !selected.series?.previousId)
      ) {
        return yield* fail(409, 'The saved review is missing its pass history')
      }
      let target = selected
      const combined = Boolean(
        selected.series?.previousId &&
        selected.result.complete &&
        (selected.phase === 'completed' || selected.phase === 'publishing'),
      )
      if (combined) {
        const chain = [row]
        let size = Buffer.byteLength(row.diff ?? '')
        let parentId = row.parentId
        while (parentId) {
          if (chain.length >= MAX_PUBLICATION_PASSES) {
            return yield* fail(409, 'This review history is too large to publish safely')
          }
          const parent = yield* q(store.reviewRow(parentId))
          if (!parent || chain.some((r) => r.id === parent.id)) {
            return yield* fail(409, 'The saved review history is incomplete')
          }
          size += Buffer.byteLength(parent.diff ?? '')
          if (size > MAX_PUBLICATION_BYTES) {
            return yield* fail(409, 'The saved review patches are too large to publish safely')
          }
          chain.push(parent)
          parentId = parent.parentId
        }
        const whole = seriesPublication(selected, chain)
        if (!whole) {
          return yield* fail(409, 'The saved passes do not account for a complete review')
        }
        target = whole
      }
      const repo = yield* q(store.repository(row.repositoryId))
      // A published plan reflects the decision made at publication, even after
      // a later preference change. Unpublished plans always use current consent.
      const descriptionSummary =
        row.publication === 'none' ? repo?.descriptionSummary === true : row.descriptionSummary
      const summaryDisabled =
        row.publication === 'none' ? repo?.summaryDisabled : row.summaryDisabled
      if (summaryDisabled && target.result) {
        // The operator's Disabled also turns off the placeholder.
        target = {
          ...target,
          result: { ...target.result, summaryPlacement: 'off', summaryPlaceholder: '' },
        }
      }
      const app = yield* q(store.hostConnection)
      const driver = app && driverFor(app)
      if (!driver || !ownsRepository(app, row.repositoryId)) {
        return yield* fail(409, 'This review belongs to another code host')
      }
      const rendered = yield* Effect.try({
        try: () => driver.publication(target, descriptionSummary),
        catch: () =>
          new HttpError({ status: 500, message: 'Could not prepare the publication preview' }),
      })
      const plan: Publication = {
        body: rendered.body,
        ...(rendered.description ? { description: rendered.description } : null),
        comments: rendered.comments,
        ...(combined ? { passes: target.series?.pass } : null),
      }
      if (
        repo &&
        row.publication === 'none' &&
        !row.cancelRequested &&
        row.phase === 'completed' &&
        row.repo === repo.fullName &&
        publishable(target)
      ) {
        plan.confirmation = planDigest(target, repo, connectionKey(app), plan)
      }
      return { row, repo, plan, target }
    })
  const publication = (id: string) => publicationPlan(id).pipe(Effect.map((p) => p.plan))

  // ---- settings ----
  const storedLimits = q(store.getMeta(REVIEW_SETTINGS_KEY)).pipe(Effect.map(decodeStored))

  const settings: Effect.Effect<ReviewSettings, HttpError> = storedLimits.pipe(
    Effect.map((stored) => resolveSettings(deps.config.review, stored)),
  )

  /** Merge UI edits into stored values. File and environment fields are read-only. */
  const updateSettings = (body: unknown) =>
    Effect.gen(function* () {
      const stored = yield* storedLimits
      const checked = validatePatch(body, resolveSettings(deps.config.review, stored))
      if (!checked.ok) {
        return yield* fail(checked.status, checked.message)
      }
      const next = { ...stored, ...checked.values }
      for (const key of checked.reset ?? []) {
        delete next[key]
      }
      yield* notify(q(store.saveReviewSettings(JSON.stringify(next))))
      return yield* settings
    })

  // ---- providers ----
  const saveProvider = (input: {
    id?: string
    name: string
    baseUrl: string
    model: string
    apiKey?: string
    /** undefined keeps the stored override (same profile only), null clears it. */
    contextWindowTokens?: number | null
    maxInputTokens?: number | null
    maxOutputTokens?: number | null
  }): Effect.Effect<Provider, HttpError> =>
    Effect.gen(function* () {
      const name = input.name.trim()
      const model = input.model.trim()
      const baseUrl = input.baseUrl.trim().replace(/\/+$/, '')
      if (!name || name.length > 100) {
        return yield* fail(400, 'Name is required (max 100 characters)')
      }
      if (!model || model.length > 200) {
        return yield* fail(400, 'Model is required (max 200 characters)')
      }
      if (!isHttpUrl(baseUrl)) {
        return yield* fail(400, 'Base URL must be an http(s) URL without credentials')
      }
      if (input.apiKey !== undefined && input.apiKey.length > 4096) {
        return yield* fail(400, 'API key is too long')
      }
      const existing = input.id ? yield* q(store.provider(input.id)) : undefined
      if (input.id && !existing) {
        return yield* fail(404, 'Provider not found')
      }
      // Limits belong to one endpoint + model. After either changes, nothing carries over unless
      // the request states it again; endpoint-reported values are always discarded.
      const unchanged = existing !== undefined && sameProfile(existing, baseUrl, model)
      const kept = existing && unchanged ? manualLimits(existing) : {}
      const manual: ModelLimits = {}
      for (const key of ['contextWindowTokens', 'maxInputTokens', 'maxOutputTokens'] as const) {
        const provided = input[key]
        const value = provided === undefined ? kept[key] : (provided ?? undefined)
        if (value !== undefined) {
          manual[key] = value
        }
      }
      const problem = modelLimitsError(manual)
      if (problem) {
        return yield* fail(400, problem)
      }
      const id = existing?.id ?? randomUUID()
      const newKey = input.apiKey?.trim() ? input.apiKey.trim() : undefined
      let apiKeySealed: string | null = existing?.apiKeySealed ?? null
      if (newKey) {
        apiKeySealed = seal(keys.credentials, identity.provider(id), newKey)
      } else if (
        existing?.apiKeySealed &&
        new URL(existing.baseUrl).origin !== new URL(baseUrl).origin
      ) {
        // A retained key is never sent to a different endpoint behind the operator's back.
        return yield* fail(400, 'Re-enter the API key when changing the endpoint origin')
      }
      const row = {
        id,
        name,
        baseUrl,
        model,
        apiKeySealed,
        contextWindowTokens: manual.contextWindowTokens ?? null,
        maxInputTokens: manual.maxInputTokens ?? null,
        maxOutputTokens: manual.maxOutputTokens ?? null,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      }
      yield* notify(q(store.upsertProvider(row, existing !== undefined && !unchanged)))
      return store.toProvider(yield* providerRow(id))
    })

  const setDefaultProvider = (id: string) =>
    Effect.gen(function* () {
      const p = yield* notify(q(store.setDefaultProvider(id)))
      return p ? store.toProvider(p) : yield* fail(404, 'Provider not found')
    })
  const deleteProvider = (id: string) =>
    notify(q(store.deleteProvider(id))).pipe(
      Effect.flatMap((deleted) =>
        deleted ? Effect.succeed({ ok: true as const }) : fail(404, 'Provider not found'),
      ),
    )

  /**
   * Ask the endpoint what it reports for this exact model and keep any valid answer. Best effort:
   * unsupported or failing `/models` changes nothing. The answer is stored only if the profile
   * (endpoint, model, key) is still the one that was asked, so an edit made meanwhile wins.
   */
  const detectLimits = (row: ProviderRow) =>
    Effect.gen(function* () {
      const config = yield* configOf(row)
      const found = yield* Effect.promise(() =>
        discoverModelLimits(deps.fetch ?? globalThis.fetch, config),
      )
      if (!found || !hasLimits(found)) {
        return
      }
      const current = detectedLimits(row)
      const same =
        found.contextWindowTokens === current.contextWindowTokens &&
        found.maxInputTokens === current.maxInputTokens &&
        found.maxOutputTokens === current.maxOutputTokens
      if (same) {
        return
      }
      const saved = yield* q(store.saveDetectedLimits(row, found))
      if (saved) {
        hub.notify()
      }
    })

  const testProvider = (id: string): Effect.Effect<Array<ProviderCheck>, HttpError> =>
    Effect.gen(function* () {
      yield* detectLimits(yield* providerRow(id))
      // Re-read so the check uses the profile as it is now, including what was just detected.
      const config = yield* modelConfig(id)
      return yield* engines.reviewer
        .testProvider(config)
        .pipe(
          Effect.mapError(
            (error) => new HttpError({ status: 502, message: safeMessage(error, [config.apiKey]) }),
          ),
        )
    })

  // ---- code host ----
  const connectHost = (input: HostConfig, webhook?: { url: string; secret: string }) =>
    Effect.gen(function* () {
      const config = {
        ...input,
        account: input.account.trim(),
        credential: input.credential.trim(),
      }
      const driver = driverFor(config)
      if (!driver) {
        return yield* fail(400, 'Unknown code host or instance')
      }
      const problem = driver.validate(config)
      if (problem) {
        return yield* fail(400, problem)
      }
      const { slug } = yield* hostRequest('connect', () => driver.connect(config), [
        config.credential,
      ])
      yield* notify(
        q(
          store.saveHost(
            config,
            slug,
            seal(keys.credentials, credentialKey(config), config.credential),
            webhook && {
              url: webhook.url,
              secretSealed: seal(keys.credentials, webhookKey(config), webhook.secret),
            },
          ),
        ),
      )
      return { slug }
    })
  // Compatibility endpoint. New clients select an explicitly registered instance.
  const connectGithub = (appId: string, privateKey: string) =>
    connectHost({ ...githubInstance, account: appId, credential: privateKey })
  const refreshHostIdentity = (config: HostConfig & { driver: HostDriver }, fresh: boolean) =>
    Effect.gen(function* () {
      const { slug, checks } = yield* hostRequest(
        'host identity',
        () => config.driver.connect(config, fresh),
        [config.credential],
      )
      // A granted permission clears the warning without waiting for the next status check.
      if (
        checks === true &&
        (yield* q(store.checksDenied(config))) &&
        (yield* q(store.setChecksDenied(config, false)))
      ) {
        hub.notify()
      }
      const app = yield* q(store.hostConnection)
      if (
        app &&
        connectionKey(app) === connectionKey(config) &&
        app.slug !== slug &&
        (yield* q(store.refreshHostSlug(config, slug)))
      ) {
        hub.notify()
      }
    })
  /** Ask the host again, at most once a minute, whether a refused permission was granted since. */
  let checksRecheckedAt = 0
  const recheckChecks = () => {
    if (Date.now() - checksRecheckedAt < CHECKS_RECHECK_MS || hub.closed.aborted) {
      return
    }
    checksRecheckedAt = Date.now()
    const task = Effect.gen(function* () {
      const config = yield* hostConfig
      if (config) {
        yield* refreshHostIdentity(config, true)
      }
    }).pipe(Effect.catchCause(() => Effect.void))
    void Effect.runPromise(task, { signal: hub.closed }).catch(() => undefined)
  }
  const syncRepositories = Effect.gen(function* () {
    const config = yield* requireHost
    yield* refreshHostIdentity(config, true)
    const repos = yield* hostRequest('repositories', () => config.driver.repositories(config), [
      config.credential,
    ])
    if (!(yield* notify(q(store.syncRepositories(repos, config))))) {
      return yield* fail(409, 'Code host changed during sync')
    }
    return yield* q(store.repositories)
  })

  const requireRepository = (id: string) =>
    q(store.repository(id)).pipe(
      Effect.flatMap((repo) => (repo ? Effect.succeed(repo) : fail(404, 'Repository not found'))),
    )

  const pullStatus = (id: string) =>
    Effect.gen(function* () {
      const target = yield* q(store.pullTarget(id))
      if (!target) {
        return yield* fail(404, 'Review not found')
      }
      const repo = yield* requireRepository(target.repositoryId)
      const config = yield* requireHost
      return yield* hostRequest(
        'pull status',
        () => config.driver.pullStatus(config, repo, target.number),
        [config.credential],
      )
    })

  const repositoryReviews = (id: string, query: { q?: string; after?: string }) =>
    Effect.gen(function* () {
      yield* requireRepository(id)
      const page = yield* q(store.repositoryReviews(id, query.q ?? '', query.after))
      return page ?? (yield* fail(400, 'Invalid history cursor'))
    })

  const pulls = (repositoryId: string) =>
    Effect.gen(function* () {
      const config = yield* requireHost
      const repo = yield* requireRepository(repositoryId)
      const open = yield* hostRequest('pulls', () => config.driver.pulls(config, repo), [
        config.credential,
      ])
      return open.map(withoutDescription)
    })

  const setDescriptionSummary = (id: string, enabled: boolean, disabled = false) =>
    Effect.gen(function* () {
      if (enabled && disabled) {
        return yield* fail(400, 'Choose only one summary placement')
      }
      const repo = yield* notify(q(store.setDescriptionSummary(id, enabled, disabled)))
      return repo ?? (yield* fail(404, 'Repository not found'))
    })

  const setRepositoryProgress = (
    id: string,
    options: { progressChecks: boolean; progressComment: boolean },
  ) =>
    Effect.gen(function* () {
      const repo = yield* notify(q(store.setRepositoryProgress(id, options)))
      return repo ?? (yield* fail(404, 'Repository not found'))
    })

  const setRepositoryFlags = (id: string, enabled: boolean, publish: boolean) =>
    Effect.gen(function* () {
      if (publish && !enabled) {
        return yield* fail(400, 'Enable automatic reviews before enabling publishing')
      }
      const repo = yield* notify(q(store.setRepositoryFlags(id, enabled, publish)))
      return repo ?? (yield* fail(404, 'Repository not found'))
    })

  const setBaseBranches = (id: string, baseBranches: Array<string> | null) =>
    Effect.gen(function* () {
      if (baseBranches && !branchMatcher(baseBranches)) {
        return yield* fail(
          400,
          'Use up to 32 simple RE2 branch patterns, each at most 256 characters.',
        )
      }
      const repo = yield* notify(q(store.setFilters(id, { baseBranches })))
      return repo ?? (yield* fail(404, 'Repository not found'))
    })

  const setSkipRules = (id: string, authors: Array<string>, titleKeywords: Array<string>) =>
    Effect.gen(function* () {
      const rules = { authors: uniqueTrimmed(authors), titleKeywords: uniqueTrimmed(titleKeywords) }
      const problem = skipRulesError(rules)
      if (problem) {
        return yield* fail(400, problem)
      }
      const repo = yield* notify(
        q(
          store.setFilters(id, {
            skipAuthors: rules.authors.length ? rules.authors : null,
            skipTitleKeywords: rules.titleKeywords.length ? rules.titleKeywords : null,
          }),
        ),
      )
      return repo ?? (yield* fail(404, 'Repository not found'))
    })

  const setPathFilters = (id: string, pathFilters: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const problem = pathFiltersError(pathFilters)
      if (problem) {
        return yield* fail(400, problem)
      }
      const repo = yield* notify(
        q(store.setFilters(id, { pathFilters: pathFilters.length ? [...pathFilters] : null })),
      )
      return repo ?? (yield* fail(404, 'Repository not found'))
    })

  const repositoryDefaults = q(store.repositoryDefaults)
  const setRepositoryDefaults = (defaults: RepositoryDefaults) =>
    notify(q(store.saveRepositoryDefaults(defaults)))

  // ---- webhook setup and registration ----
  const enableWebhook = (origin: string | undefined) =>
    Effect.gen(function* () {
      const config = yield* requireHost
      const { driver } = config
      if (!driver.configureWebhook || !driver.verifyWebhook) {
        return yield* fail(400, 'This code host doesn’t support instant updates')
      }
      const base = publicOrigin(origin)
      if (!base.ok) {
        return yield* fail(400, base.message)
      }
      if (!base.reachable) {
        return yield* fail(
          400,
          base.origin.startsWith('https:')
            ? `GitHub can’t reach ${base.origin} because it only points to this computer. Open Rook at an address GitHub can reach and try again.`
            : `GitHub sends updates only over HTTPS. Open Rook at its HTTPS address and try again.`,
        )
      }
      const url = `${base.origin}${WEBHOOK_PATH}`
      const secret = randomBytes(32).toString('hex')
      yield* hostRequest(
        'webhook setup',
        () => driver.configureWebhook?.(config, { url, secret }) ?? Promise.resolve(),
        [config.credential, secret],
      )
      const saved = yield* notify(
        q(store.saveHostWebhook(config, url, seal(keys.credentials, webhookKey(config), secret))),
      )
      if (!saved) {
        return yield* fail(409, 'The code host changed while setting this up. Try again.')
      }
      return { url }
    })

  // One-time states for host registrations, bound to the user who started them.
  const registrations = new Map<string, { username: string; expires: number; hookUrl?: string }>()
  const registrar = () =>
    engines.hosts.find(
      (driver) =>
        sameInstance(driver, githubInstance) &&
        driver.registrationForm &&
        driver.completeRegistration,
    )
  const startRegistration = (
    who: Identity,
    origin: string | undefined,
    options: { posting: boolean; owner?: string; returnTo?: 'repositories' | 'welcome' },
  ) =>
    Effect.gen(function* () {
      const driver = registrar()
      if (!driver?.registrationForm) {
        return yield* fail(400, 'Creating an App from Rook isn’t available')
      }
      // The owner becomes part of a GitHub address. Only a bare login is accepted.
      if (options.owner !== undefined && !isGithubLogin(options.owner)) {
        return yield* fail(400, 'Enter the organization’s GitHub name, like acme-labs')
      }
      const base = publicOrigin(origin)
      if (!base.ok) {
        return yield* fail(400, base.message)
      }
      const now = Date.now()
      for (const [key, entry] of registrations) {
        if (entry.expires <= now || registrations.size >= 16) {
          registrations.delete(key)
        }
      }
      const state = randomBytes(24).toString('base64url')
      const hookUrl = base.reachable ? `${base.origin}${WEBHOOK_PATH}` : undefined
      registrations.set(state, {
        username: who.username,
        expires: now + REGISTRATION_TTL_MS,
        ...(hookUrl ? { hookUrl } : null),
      })
      return {
        ...driver.registrationForm({
          origin: base.origin,
          redirectUrl: `${base.origin}/${options.returnTo === 'welcome' ? 'welcome' : 'repositories'}`,
          ...(hookUrl ? { hookUrl } : null),
          posting: options.posting,
          ...(options.owner ? { owner: options.owner } : null),
          state,
        }),
        webhook: Boolean(hookUrl),
      }
    })
  const finishRegistration = (who: Identity, code: string, state: string) =>
    Effect.gen(function* () {
      const entry = registrations.get(state)
      registrations.delete(state)
      if (!entry || entry.expires <= Date.now() || entry.username !== who.username) {
        return yield* fail(
          400,
          'This GitHub App setup has expired or was started elsewhere. Start again from Rook.',
        )
      }
      const driver = registrar()
      if (!driver?.completeRegistration) {
        return yield* fail(400, 'Creating an App from Rook isn’t available')
      }
      const complete = driver.completeRegistration
      const created = yield* hostRequest('registration', () => complete(code))
      return yield* connectHost(
        { ...githubInstance, account: created.account, credential: created.credential },
        created.webhookSecret && entry.hookUrl
          ? { url: entry.hookUrl, secret: created.webhookSecret }
          : undefined,
      )
    })

  // ---- reviews ----
  const running = new Map<string, AbortController>()
  const superseded = new Error('Superseded by a newer head')
  const enqueue = (input: {
    host?: HostIdentity
    repo: Repository
    pr: PullRequest
    providerId: string
    model: string
    preview: boolean
    trigger: 'manual' | 'automatic' | 'command'
    runKey?: string
    /** Opt-in token budget for automatic continuation; explicit private previews only. */
    maxTotalTokens?: number
  }) =>
    notify(
      q(
        store.insertReview(
          {
            id: randomUUID(),
            repositoryId: input.repo.id,
            repo: input.repo.fullName,
            number: input.pr.number,
            pr: input.pr,
            headSha: input.pr.headSha,
            baseSha: input.pr.baseSha,
            preview: input.preview,
            trigger: input.trigger,
            providerId: input.providerId,
            model: input.model,
            runKey: input.runKey ?? null,
            ...(input.maxTotalTokens !== undefined && input.preview && input.trigger === 'manual'
              ? {
                  autoContinue: {
                    maxTotalTokens: input.maxTotalTokens,
                    usedTokens: 0,
                    status: 'active' as const,
                  },
                }
              : null),
          },
          input.host,
          input.host ? input.repo : undefined,
        ),
      ),
    ).pipe(
      Effect.tap((created) =>
        Effect.sync(() => {
          for (const id of created?.interrupted ?? []) {
            running.get(id)?.abort(superseded)
          }
        }),
      ),
    )

  /** Explicit preview pinned to the selected head. Never publishes. */
  const createPreview = (input: {
    repositoryId: string
    number: number
    providerId: string
    headSha: string
    /** Explicit opt-in: continue automatically until this many tokens were spent in total. */
    maxTotalTokens?: number
  }) =>
    Effect.gen(function* () {
      if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(input.headSha)) {
        return yield* fail(400, 'headSha must be a full commit id')
      }
      const max = input.maxTotalTokens
      if (invalidAllowance(max)) {
        return yield* fail(400, allowanceError)
      }
      const provider = yield* q(store.provider(input.providerId))
      if (!provider) {
        return yield* fail(404, 'Provider not found')
      }
      const repo = yield* requireRepository(input.repositoryId)
      const list = yield* pulls(repo.id)
      const pr = list.find((p) => p.number === input.number)
      if (!pr) {
        return yield* fail(404, 'Pull request not found or not open')
      }
      if (pr.headSha !== input.headSha) {
        return yield* fail(409, 'The pull request has new commits. Refresh and try again.')
      }
      const row = yield* enqueue({
        repo,
        pr,
        providerId: provider.id,
        model: provider.model,
        preview: true,
        trigger: 'manual',
        ...(max !== undefined ? { maxTotalTokens: max } : null),
      })
      if (!row) {
        return yield* fail(500, 'Internal error')
      }
      return yield* review(row.id)
    })

  const cancel = (id: string) =>
    Effect.gen(function* () {
      yield* review(id)
      // May resolve to the live pass of an automatic chain this review started.
      const cancelled = yield* notify(q(store.requestCancel(id)))
      if (cancelled.outcome === 'requested') {
        running.get(cancelled.id)?.abort()
      }
      return yield* review(id)
    })

  /** Re-run as an explicit preview of the same pinned PR state. */
  const retry = (id: string) =>
    Effect.gen(function* () {
      const row = yield* q(store.reviewRow(id))
      if (!row) {
        return yield* fail(404, 'Review not found')
      }
      if (!TERMINAL_PHASES.includes(row.phase)) {
        return yield* fail(409, 'Only finished reviews can be retried')
      }
      const repo = yield* requireRepository(row.repositoryId)
      const provider = yield* q(store.provider(row.providerId))
      if (!provider) {
        return yield* fail(409, 'The provider for this review was removed')
      }
      const created = yield* enqueue({
        repo,
        pr: row.pr,
        providerId: provider.id,
        model: provider.model,
        preview: true,
        trigger: 'manual',
      })
      if (!created) {
        return yield* fail(500, 'Internal error')
      }
      return yield* review(created.id)
    })

  /**
   * Queue the next pass of an incomplete review: the same pinned change, provider and filters, a
   * fresh budget, always a private manual preview. Repeating the request returns the live child.
   */
  const continueReview = (id: string, maxTotalTokens?: number) =>
    Effect.gen(function* () {
      if (invalidAllowance(maxTotalTokens)) {
        return yield* fail(400, allowanceError)
      }
      const parent = yield* q(store.reviewRow(id))
      if (!parent) {
        return yield* fail(404, 'Review not found')
      }
      const live = yield* q(store.liveChild(id))
      if (live) {
        return yield* review(live)
      }
      const continuation = continuationOf(parent)
      if (!continuable(parent) || !continuation) {
        return yield* fail(409, 'This review can’t be continued. Start a new review instead.')
      }
      const repo = yield* requireRepository(parent.repositoryId)
      const problem = scopeProblem(
        parent,
        continuation,
        yield* q(store.provider(parent.providerId)),
        repo,
      )
      if (problem) {
        return yield* fail(409, problem)
      }
      const outcome = yield* notify(q(store.insertContinuation(id, randomUUID(), maxTotalTokens)))
      if (outcome.status === 'missing') {
        return yield* fail(404, 'Review not found')
      }
      if (outcome.status === 'unavailable') {
        return yield* fail(409, 'This review can’t be continued. Start a new review instead.')
      }
      return yield* review(outcome.id)
    })

  // ---- worker ----

  /** Serialize progress writes so activity order matches the reviewer's order. */
  const progressWriter = (id: string) => {
    let chain: Promise<unknown> = Promise.resolve()
    let count = 0
    let files: Progress['files']
    return {
      push(p: Progress, context?: { diff: string; policy: Array<string> }) {
        if (count++ > 2000) {
          return
        } // bound the durable activity record
        // The inbox snapshot carries just the latest event. A tool call isn't a
        // new coverage measurement and must not erase the last real file count.
        files = p.phase === 'investigating' ? (p.files ?? files) : undefined
        const activity: Progress = {
          phase: p.phase,
          message: String(p.message ?? '').slice(0, 300),
          ...(p.tool ? { tool: String(p.tool).slice(0, 80) } : null),
          ...(p.path ? { path: String(p.path).slice(0, 300) } : null),
          ...(files ? { files } : null),
          ...(typeof p.completed === 'number' ? { completed: p.completed } : null),
          ...(typeof p.total === 'number' ? { total: p.total } : null),
        }
        const phase: Phase | undefined = ['preparing', 'investigating', 'verifying'].includes(
          p.phase,
        )
          ? p.phase
          : undefined
        chain = chain
          .then(() =>
            Effect.runPromise(
              store.transition(id, { ...context, ...(phase ? { phase } : null) }, activity),
            ),
          )
          .then(() => hub.notify())
          .catch((error: unknown) => log('error', `progress write failed: ${safeMessage(error)}`))
      },
      flush: () => chain,
    }
  }

  const finish = (
    id: string,
    update: Parameters<Store['transition']>[1],
    message: string,
    phase: Phase,
  ) => notify(q(store.transition(id, { ...update, phase }, { phase, message })))

  /** Separate from the worker and its automatic publication policy. A lost
   * connection must not leave the operator guessing whether it is safe to retry. */
  const signDescription = (text: string) =>
    createHmac('sha256', keys.description).update(text).digest('hex')
  const canCreateSummary = (repo: Repository, number: number) => async () =>
    !(await Effect.runPromise(store.unresolvedComment(repo.id, number)))
  /** The automatic review this continuation series started from, when that
   * review was allowed to post and nothing newer has replaced it. */
  const publishingRoot = (row: ReviewRow, repo: Repository) =>
    Effect.gen(function* () {
      let root = row
      for (let step = 0; step < 64 && root.parentId; step++) {
        const parent = yield* q(store.reviewRow(root.parentId))
        if (!parent) {
          return false
        }
        root = parent
      }
      return (
        !root.parentId &&
        root.trigger !== 'manual' &&
        !root.preview &&
        root.publication === 'none' &&
        root.headSha === row.headSha &&
        root.baseSha === row.baseSha &&
        !row.cancelRequested &&
        repo.enabled &&
        repo.publish &&
        !(yield* q(store.newerReviewExists(root)))
      )
    })

  const publishReview = (id: string, confirmation: string, automatic = false) =>
    Effect.gen(function* () {
      const { row, repo, plan, target } = yield* publicationPlan(id)
      if (!repo || !plan.confirmation || plan.confirmation !== confirmation) {
        return yield* fail(
          409,
          'This review cannot be published from this preview. Refresh and check its status.',
        )
      }
      const config = yield* requireHost
      if (planDigest(target, repo, connectionKey(config), plan) !== confirmation) {
        return yield* fail(409, 'The code host connection changed. Refresh the preview.')
      }
      if (
        !(yield* notify(
          q(
            store.claimPublication(
              id,
              row.updatedAt,
              Boolean(plan.description),
              repo.summaryDisabled,
            ),
          ),
        ))
      ) {
        return yield* fail(409, 'The publication status changed. Refresh this review.')
      }
      let attempted = false
      const outcome = yield* Effect.result(
        Effect.tryPromise({
          try: () =>
            config.driver.publishOnce(config, repo, target, {
              plan,
              canCreateSummary: canCreateSummary(repo, target.pr.number),
              signDescription,
              onWrite: () => {
                attempted = true
              },
            }),
          catch: (cause) => safeMessage(cause, [config.credential]),
        }),
      )
      if (outcome._tag === 'Failure') {
        const message = outcome.failure
        if (!attempted) {
          yield* finish(
            id,
            { publication: 'none' },
            'Publishing stopped before anything was written to GitHub',
            'completed',
          )
          return yield* fail(409, `Nothing posted. ${message}`)
        }
        yield* finish(
          id,
          {
            publication: 'ambiguous',
            error: `Check the pull request before trying again. ${message}`,
          },
          'Publishing could not be confirmed. Check the pull request on GitHub before trying again.',
          'completed',
        )
        return yield* fail(
          502,
          'Publishing could not be confirmed. Check the pull request on GitHub.',
        )
      }
      yield* finish(
        id,
        { publication: 'published' },
        automatic ? 'Published' : 'Published to GitHub by request',
        'completed',
      )
      return yield* review(id)
    }).pipe(Effect.uninterruptible)

  const execute = (id: string) =>
    Effect.gen(function* () {
      const row = yield* q(store.reviewRow(id))
      if (!row) {
        return
      }
      const controller = new AbortController()
      running.set(id, controller)
      const timeout = setTimeout(
        () => controller.abort(new Error('The review ran past its time limit')),
        RUN_TIMEOUT_MS,
      )
      const writer = progressWriter(id)
      let secrets: Array<string | undefined> | undefined
      // Budget status for an automatic chain that stops before this pass reached the provider:
      // nothing was spent, so the recorded total stays exact.
      const halted = row.autoContinue
        ? { autoContinue: { ...row.autoContinue, status: 'stopped' as const } }
        : {}
      try {
        if (row.cancelRequested) {
          const stale = row.trigger !== 'manual' && (yield* q(store.newerReviewExists(row)))
          return yield* finish(
            id,
            { ...halted },
            stale ? 'Superseded by a newer head' : 'Cancelled',
            stale ? 'superseded' : 'cancelled',
          )
        }
        const repo = yield* q(store.repository(row.repositoryId))
        if (!repo) {
          return yield* finish(
            id,
            { error: 'Repository is no longer accessible', ...halted },
            'Repository unavailable',
            'failed',
          )
        }
        const config = yield* requireHost
        const provider = yield* providerRow(row.providerId)
        const model = yield* configOf(provider)
        // Limits are read when the job starts; later edits apply to the next run.
        const configured = yield* settings
        const budget = effectiveLimits(configured)
        const adaptive = adaptiveKeys.filter((key) => configured[key].source === 'default')
        secrets = [config.credential, model.apiKey]
        // The scope this pass runs under; stored with its checkpoint so a later pass can verify it.
        const pathFilters = [...(repo.pathFilters ?? [])]
        let resume: Continuation | undefined
        if (row.parentId) {
          // Validate against the earlier pass before any code reaches the provider.
          const parent = yield* q(store.reviewRow(row.parentId))
          resume = parent?.phase === 'incomplete' ? continuationOf(parent) : undefined
          const problem =
            parent && resume ? scopeProblem(parent, resume, provider, repo) : undefined
          if (!parent || !resume) {
            return yield* finish(
              id,
              { error: 'The earlier pass can no longer be continued', ...halted },
              'Review failed because the earlier pass can no longer be continued',
              'failed',
            )
          }
          if (problem) {
            return yield* finish(
              id,
              { error: problem, ...halted },
              `Review failed: ${problem}`,
              'failed',
            )
          }
        }
        // An automatic pass is capped by what is left of the total budget as well as by the
        // current per-pass settings. A chain only queues a pass when enough is left; this guards
        // against stale or tampered state.
        const auto = row.autoContinue
        const remaining =
          auto?.status === 'active' && auto.usedTokens !== null
            ? auto.maxTotalTokens - auto.usedTokens
            : 0
        if (auto && remaining < MIN_PASS_TOKENS) {
          const message = 'The total token budget for automatic continuation is used up.'
          return yield* finish(
            id,
            {
              error: message,
              autoContinue: { ...auto, status: auto.usedTokens === null ? 'unknown' : 'limit' },
            },
            `Review failed: ${message}`,
            'failed',
          )
        }
        const passBudget = auto
          ? { ...budget, maxTokens: Math.min(budget.maxTokens, remaining) }
          : budget
        const progress: { checkpoint?: ReviewCheckpoint } = {}
        let memory: ReviewRow['memory'] = null
        const baseline = yield* q(store.automaticBaseline(row))
        // A prior preview is not a published finding. Always re-evaluate the head;
        // only the publisher can suppress duplicates against actual GitHub threads.
        const pr = row.pr
        let context: { diff: string; policy: Array<string> } | undefined
        let pendingContext: typeof context
        const result = yield* Effect.tryPromise({
          try: (interrupted) => {
            interrupted.addEventListener(
              'abort',
              () => controller.abort(new Error('Interrupted')),
              { once: true },
            )
            return config.driver.withSnapshot(config, repo, pr, controller.signal, (cwd) =>
              Effect.runPromise(
                engines.reviewer.review(
                  {
                    cwd,
                    base: pr.baseSha,
                    head: pr.headSha,
                    title: pr.title,
                    model,
                    automatic: row.trigger === 'automatic',
                    ...(baseline ? { baseline } : null),
                    onMemory: (next) => {
                      memory = next
                    },
                    onProgress: (p) => {
                      // Attach the filtered patch once to the next real activity, so
                      // the UI can show it without inventing a phase transition.
                      writer.push(p, pendingContext)
                      pendingContext = undefined
                    },
                    onContext: (c) => {
                      context = { diff: c.diff.slice(0, 2_000_000), policy: c.policy.slice(0, 200) }
                      pendingContext = context
                    },
                  },
                  {
                    budget: passBudget,
                    adaptive,
                    pathFilters,
                    ...(resume ? { resume: resume.checkpoint } : null),
                    onCheckpoint: (next) => {
                      progress.checkpoint = next
                    },
                  },
                ),
                { signal: controller.signal },
              ),
            )
          },
          catch: (error) => error,
        }).pipe(Effect.result)
        yield* Effect.promise(() => writer.flush())

        const latest = yield* q(store.reviewRow(id))
        const update = result._tag === 'Success' ? { result: result.success, ...context } : {}
        // Result, progress and resume state commit in one write; a stored checkpoint exists only
        // for an incomplete result that can really continue.
        const committed =
          result._tag === 'Success'
            ? {
                ...update,
                ...(result.success.complete && row.trigger === 'automatic' && memory
                  ? { memory }
                  : null),
                ...seriesUpdate(row.series, progress.checkpoint, result.success.complete, {
                  model: provider.model,
                  origin: originOf(provider.baseUrl),
                  pathFilters,
                }),
              }
            : update
        const stopping = latest?.cancelRequested === true || controller.signal.aborted
        // Cumulative spend and budget status of an automatic chain after this pass.
        const nextAuto =
          auto && result._tag === 'Success'
            ? autoContinueAfter({
                auto,
                usage: result.success.usage,
                complete: result.success.complete,
                cancelled: stopping,
                pass: row.series?.pass ?? 1,
                resumable: 'continuation' in committed && committed.continuation !== undefined,
                before: resume?.checkpoint ?? { completedFiles: 0, reviewedLines: 0 },
                after: progress.checkpoint,
              })
            : undefined
        // A pass that stopped without a result may have spent tokens nobody reported.
        const stopped = auto
          ? {
              autoContinue: {
                ...(nextAuto ?? { ...auto, usedTokens: null }),
                status: 'stopped' as const,
              },
            }
          : {}
        // An unfinished automatic review that covered most of the change, or found a verified
        // issue, may still post with a note on its gap. Every other partial result stays here.
        const gap =
          result._tag === 'Success' && !result.success.complete
            ? publishableGap(result.success)
            : undefined
        if (result._tag === 'Success' && !result.success.complete && !stopping && !gap) {
          if (nextAuto?.status === 'active') {
            // Commit this pass and queue the next one atomically; a cancel that lands first wins.
            yield* notify(q(store.continueAutomatically(id, committed, nextAuto, randomUUID())))
            return
          }
          return yield* finish(
            id,
            { ...committed, ...(nextAuto ? { autoContinue: nextAuto } : null) },
            'Review incomplete, so nothing will be published',
            'incomplete',
          )
        }
        // A newer head requests cancellation too. Resolve that distinction once,
        // whether the investigator returned a result or threw while stopping.
        if (latest?.cancelRequested || controller.signal.aborted) {
          if (
            controller.signal.reason === superseded ||
            (latest && latest.trigger !== 'manual' && (yield* q(store.newerReviewExists(latest))))
          ) {
            return yield* finish(
              id,
              { ...update, ...stopped },
              'Superseded by a newer head',
              'superseded',
            )
          }
          if (latest?.cancelRequested) {
            return yield* finish(id, { ...update, ...stopped }, 'Cancelled', 'cancelled')
          }
          const reason =
            controller.signal.reason instanceof Error
              ? safeMessage(controller.signal.reason, secrets)
              : 'Aborted'
          return yield* finish(id, { error: reason, ...stopped }, reason, 'failed')
        }
        if (result._tag === 'Failure') {
          const message = safeMessage(result.failure, secrets)
          return yield* finish(
            id,
            { error: message, ...stopped },
            `Review failed: ${message}`,
            'failed',
          )
        }
        // Publication guard: re-read repository flags now, not at enqueue time.
        const repoNow = yield* q(store.repository(row.repositoryId))
        const activeHost = yield* q(store.hostConnection)
        if (
          !activeHost ||
          connectionKey(activeHost) !== connectionKey(config) ||
          repoNow?.installationId !== repo.installationId ||
          repoNow?.fullName !== row.repo ||
          !latest ||
          !mayPublish(latest, repoNow) ||
          (yield* q(store.newerReviewExists(latest)))
        ) {
          if (gap) {
            return yield* finish(
              id,
              { ...committed, ...(nextAuto ? { autoContinue: nextAuto } : null) },
              'Review incomplete, so nothing will be published',
              'incomplete',
            )
          }
          const done = yield* finish(
            id,
            { ...committed, ...(nextAuto ? { autoContinue: nextAuto } : null) },
            row.preview
              ? 'Review complete'
              : 'Review complete. Publishing is off for this repository.',
            'completed',
          )
          // A continuation of an automatic review that was allowed to post
          // finishes what that review started. The one-time publisher
          // rebuilds the whole series and rechecks the live pull request.
          if (
            latest?.parentId &&
            repoNow &&
            activeHost &&
            connectionKey(activeHost) === connectionKey(config) &&
            repoNow?.installationId === repo.installationId &&
            repoNow.fullName === row.repo &&
            (yield* publishingRoot(latest, repoNow))
          ) {
            const plan = yield* publicationPlan(id).pipe(Effect.option)
            if (plan._tag === 'Some' && plan.value.plan.confirmation) {
              yield* publishReview(id, plan.value.plan.confirmation, true).pipe(Effect.ignore)
            }
          }
          return done
        }
        yield* notify(
          q(
            store.transition(
              id,
              {
                ...committed,
                phase: 'publishing',
                publication: 'pending',
                descriptionSummary: repoNow.descriptionSummary === true,
                summaryDisabled: repoNow.summaryDisabled === true,
              },
              { phase: 'publishing', message: 'Publishing to GitHub' },
            ),
          ),
        )
        const publishTo = repoNow
        const full = yield* review(id)
        const published = yield* Effect.tryPromise({
          try: () =>
            config.driver.publish(
              config,
              publishTo,
              full,
              signDescription,
              canCreateSummary(publishTo, row.number),
            ),
          catch: (error) => error,
        }).pipe(Effect.result)
        // A review posted with a gap stays incomplete: its status check is neutral and it is
        // never a baseline, so the next push reviews the gap again.
        const outcome: Phase = gap ? 'incomplete' : 'completed'
        if (published._tag === 'Failure') {
          const message = safeMessage(published.failure, secrets)
          // Never retry a write blindly: the request may have succeeded.
          return yield* finish(
            id,
            { publication: 'ambiguous', error: `Publishing failed. ${message}` },
            'Publishing failed. Check the pull request on GitHub before trying again.',
            outcome,
          )
        }
        return yield* finish(
          id,
          { publication: 'published' },
          gap
            ? 'Published with a note on what Rook did not review. The next push reviews it again.'
            : 'Published',
          outcome,
        )
      } finally {
        clearTimeout(timeout)
        running.delete(id)
      }
    }).pipe(
      Effect.catch((error: HttpError) =>
        q(store.reviewRow(id)).pipe(
          Effect.flatMap((current) =>
            finish(
              id,
              {
                error: error.message,
                // Where the pass failed is not known here, so neither is its spend.
                ...(current?.autoContinue
                  ? {
                      autoContinue: {
                        ...current.autoContinue,
                        usedTokens: null,
                        status: 'stopped' as const,
                      },
                    }
                  : null),
              },
              `Review failed: ${error.message}`,
              'failed',
            ),
          ),
          Effect.ignore,
        ),
      ),
    )

  /** Claim and run one queued review. Returns false when the queue is empty. */
  const runNext = Effect.gen(function* () {
    const id = yield* q(store.claim)
    if (!id) {
      return false
    }
    hub.notify()
    yield* execute(id)
    return true
  })

  const recover = (development: boolean) => notify(q(store.recover(MAX_ATTEMPTS, development)))

  // ---- polling ----
  const failures = new Map<string, { count: number; until: number }>()

  // Key the small, in-memory policy cache to an immutable target and exact
  // connection. Store only parsed predicates, never raw config or credentials.
  const rules = new Map<string, ReturnType<typeof automaticRules>>()
  const skipNotes = new Set<string>()
  const eligiblePulls = async (
    config: HostConfig & { driver: HostDriver },
    repo: Repository,
    open: Array<OpenPullRequest>,
  ) => {
    const eligible: Array<PullRequest> = []
    const override = repo.baseBranches ? branchMatcher(repo.baseBranches) : undefined
    if (repo.baseBranches && !override) {
      return eligible
    }
    const unavailable = new Set<string>()
    const skip = { authors: repo.skipAuthors, titleKeywords: repo.skipTitleKeywords }
    for (const pr of open) {
      const skipped = skippedBy(pr, skip)
      if (skipped) {
        // One quiet line per pushed head, not one per poll.
        const note = [repo.id, pr.number, pr.headSha].join(':')
        if (!skipNotes.has(note)) {
          if (skipNotes.size >= 512) {
            skipNotes.clear()
          }
          skipNotes.add(note)
          log(
            'info',
            `Skipped an automatic review of ${repo.fullName}#${pr.number} because of its ${skipped === 'author' ? 'author' : 'title'}.`,
          )
        }
        continue
      }
      if (
        pr.draft ||
        pr.fork ||
        !pr.defaultBranch ||
        (repo.automaticSince &&
          !(Date.parse(pr.createdAt ?? '') > Date.parse(repo.automaticSince))) ||
        (override && pr.base !== pr.defaultBranch && !override(pr.base)) ||
        unavailable.has(pr.baseSha)
      ) {
        continue
      }
      const key = JSON.stringify([connectionKey(config), repo.id, repo.installationId, pr.baseSha])
      let allows = rules.get(key)
      if (!allows) {
        try {
          const text = await config.driver.reviewConfig?.(config, repo, pr.baseSha)
          allows = automaticRules(text)
          if (rules.size >= 128) {
            const first = rules.keys().next()
            if (!first.done) {
              rules.delete(first.value)
            }
          }
          rules.set(key, allows)
        } catch {
          // A transient failure is not an absent policy. Keep other targets
          // and explicit commands working and retry this target on the next poll.
          unavailable.add(pr.baseSha)
          log(
            'warn',
            `Could not read the automatic review rules for ${repo.fullName}. Skipping it until the next check.`,
          )
          continue
        }
      }
      if (allows(pr, override)) {
        eligible.push(withoutDescription(pr))
      }
    }
    return eligible
  }

  // A merged or closed pull request can't receive the review anymore, so stop
  // spending on it. Only automatic and command runs, never reviews started by
  // hand. The open list can be truncated, so confirm each one with the host.
  const stopClosed = (
    config: HostConfig & { driver: HostDriver },
    repo: Repository,
    open: Array<PullRequest>,
  ) =>
    Effect.gen(function* () {
      const listed = new Set(open.map((pr) => pr.number))
      const candidates = (yield* q(store.openAutomatic(repo.id))).filter(
        (r) => !listed.has(r.number),
      )
      const states = new Map<number, string | undefined>()
      for (const row of candidates) {
        if (!states.has(row.number)) {
          const status = yield* Effect.tryPromise(() =>
            config.driver.pullStatus(config, repo, row.number),
          ).pipe(Effect.option)
          states.set(row.number, status._tag === 'Some' ? status.value.state : undefined)
        }
        const state = states.get(row.number)
        if (state !== 'merged' && state !== 'closed') {
          continue
        }
        yield* q(
          store.transition(
            row.id,
            {},
            { phase: 'cancelled', message: `Stopping because the pull request was ${state}` },
          ),
        )
        const cancelled = yield* notify(q(store.requestCancel(row.id)))
        if (cancelled.outcome === 'requested') {
          running.get(cancelled.id)?.abort()
        }
      }
    })

  const pollRepository = (
    config: HostConfig & { driver: HostDriver },
    repo: Repository,
    provider: { id: string; model: string },
  ) =>
    Effect.gen(function* () {
      const backoff = failures.get(repo.id)
      if (backoff && backoff.until > Date.now()) {
        return
      }
      const result = yield* Effect.tryPromise(async () => {
        const open = await config.driver.pulls(config, repo)
        const row = await Effect.runPromise(store.repositoryRow(repo.id))
        const since = row?.commandsSince ?? new Date(Date.now() - 60 * 60_000).toISOString()
        // GitHub timestamps have second precision. Overlap the cursor and
        // deduplicate by comment id, without crossing the opt-in boundary.
        const startedAt = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString()
        const requests = await config.driver.commands(config, repo, since)
        const eligible = await eligiblePulls(config, repo, open)
        return { open, eligible, requests, startedAt }
      }).pipe(Effect.result)
      if (result._tag === 'Failure') {
        const count = (backoff?.count ?? 0) + 1
        failures.set(repo.id, {
          count,
          until: Date.now() + Math.min(2 ** count * 60_000, 60 * 60_000),
        })
        log(
          'warn',
          `polling ${repo.fullName} failed: ${safeMessage(result.failure, [config.credential])}`,
        )
        return
      }
      failures.delete(repo.id)
      const { open, eligible, requests, startedAt } = result.success
      const activeHost = yield* q(store.hostConnection)
      if (!activeHost || connectionKey(activeHost) !== connectionKey(config)) {
        return
      }
      for (const pr of eligible) {
        const runKey = [repo.installationId, repo.id, pr.number, pr.base, pr.headSha].join(':')
        yield* enqueue({
          repo,
          pr,
          providerId: provider.id,
          model: provider.model,
          host: config,
          preview: !repo.publish,
          trigger: 'automatic',
          runKey,
        })
      }
      for (const request of requests) {
        if (
          repo.automaticSince &&
          !(Date.parse(request.createdAt) >= Date.parse(repo.automaticSince))
        ) {
          continue
        }
        const fresh = yield* q(
          store.recordCommand(request.id, repo.id, request.number, request.createdAt),
        )
        if (!fresh) {
          continue
        }
        const listed = open.find((p) => p.number === request.number)
        // An explicit command still works when the description asks to skip automatic reviews.
        const pr = listed && withoutDescription(listed)
        // A comment cannot substitute for explicit consent to send fork code.
        if (!pr || pr.fork || pr.draft) {
          continue
        }
        const created = yield* enqueue({
          repo,
          pr,
          providerId: provider.id,
          model: provider.model,
          host: config,
          preview: !repo.publish,
          trigger: 'command',
        })
        if (created) {
          yield* q(store.linkCommand(request.id, created.id))
        }
      }
      yield* stopClosed(config, repo, open)
      yield* q(store.markPolled(repo, startedAt))
    })

  const pollOnce = Effect.gen(function* () {
    const config = yield* hostConfig
    if (!config) {
      return
    }
    // The GitHub adapter memoizes /app for ten minutes. An identity lookup
    // outage must not prevent polling PRs with a valid installation token.
    yield* refreshHostIdentity(config, false).pipe(Effect.catch(() => Effect.void))
    const providers = yield* q(store.providers)
    const provider = providers[0] // explicit default first, otherwise the first saved provider
    if (!provider) {
      return
    }
    const repos = (yield* q(store.repositories)).filter((r) => r.enabled)
    for (const repo of repos) {
      // A webhook wake-up is already looking at this repository.
      if (!polls.has(repo.id)) {
        yield* exclusive(repo.id, pollRepository(config, repo, provider), pollById(repo.id))
      }
    }
  })

  // ---- webhook wake-ups ----
  // Polling stays the source of truth. A delivery only makes the next look happen sooner, and
  // every decision is made from what the host API returns, never from the payload.
  const polls = new Map<string, { again: boolean }>()
  const wakes = new Set<Promise<void>>()
  const exclusive = <E>(
    key: string,
    first: Effect.Effect<void, E>,
    again: Effect.Effect<void, E>,
  ) =>
    Effect.gen(function* () {
      const state = { again: false }
      polls.set(key, state)
      yield* first
      while (state.again && !hub.closed.aborted) {
        state.again = false
        yield* again
      }
    }).pipe(Effect.ensuring(Effect.sync(() => polls.delete(key))))

  const pollById = (id: string) =>
    Effect.gen(function* () {
      const config = yield* hostConfig
      const provider = (yield* q(store.providers))[0]
      const repo = yield* q(store.repository(id))
      if (!config || !provider || !repo?.enabled || !ownsRepository(config, repo.id)) {
        return
      }
      yield* pollRepository(config, repo, provider)
    })

  const syncQuietly = syncRepositories.pipe(Effect.asVoid)

  /** Coalesce bursts: one look at a time per key, plus one more if anything arrived meanwhile. */
  const wake = (key: string, task: Effect.Effect<void, HttpError>) => {
    const current = polls.get(key)
    if (current) {
      current.again = true
      return
    }
    const quiet = task.pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() =>
          log('warn', `webhook wake-up failed: ${safeMessage(Cause.squash(cause))}`),
        ),
      ),
    )
    const promise = Effect.runPromise(exclusive(key, quiet, quiet), { signal: hub.closed }).catch(
      () => undefined,
    )
    wakes.add(promise)
    void promise.finally(() => wakes.delete(promise))
  }
  /** Resolves when every wake-up started so far has finished (tests and shutdown). */
  const settleWakes = async () => {
    while (wakes.size > 0) {
      await Promise.all(wakes)
    }
  }

  const deliveries = new Set<string>()
  const receiveWebhook = (request: WebhookRequest) =>
    Effect.gen(function* () {
      const row = yield* q(store.hostConnection)
      const driver = row ? driverFor(row) : undefined
      const hook = row ? yield* q(store.hostWebhook(row)) : undefined
      if (!row || !hook || !driver?.verifyWebhook) {
        return 401
      }
      const secret = yield* Effect.try(() =>
        open(keys.credentials, webhookKey(row), hook.secretSealed),
      ).pipe(Effect.option)
      if (secret._tag === 'None') {
        log('warn', 'The stored webhook secret could not be read. Turn on instant updates again.')
        return 401
      }
      const verdict = driver.verifyWebhook(row, request, secret.value)
      if (verdict.status === 'unauthorized') {
        return 401
      }
      if (verdict.status === 'malformed') {
        return 400
      }
      // Replays are acknowledged and ignored. Run keys and command IDs dedupe the work anyway.
      if (deliveries.has(verdict.deliveryId)) {
        return 202
      }
      deliveries.add(verdict.deliveryId)
      if (deliveries.size > MAX_REMEMBERED_DELIVERIES) {
        const oldest = deliveries.values().next()
        if (!oldest.done) {
          deliveries.delete(oldest.value)
        }
      }
      if (yield* q(store.markWebhookDelivery(row, new Date().toISOString()))) {
        hub.notify()
      }
      const { wake: target } = verdict
      if (target.kind === 'repository') {
        wake(target.repositoryId, pollById(target.repositoryId))
      } else if (target.kind === 'sync') {
        wake('sync', syncQuietly)
      }
      return 202
    })

  return {
    deps,
    status,
    snapshot,
    review,
    publication,
    publishReview,
    settings,
    updateSettings,
    saveProvider,
    deleteProvider,
    setDefaultProvider,
    repositoryReviews,
    testProvider,
    connectHost,
    connectGithub,
    syncRepositories,
    repositoryDefaults,
    setRepositoryDefaults,
    enableWebhook,
    startRegistration,
    finishRegistration,
    receiveWebhook,
    settleWakes,
    pulls,
    pullStatus,
    setRepositoryProgress,
    setRepositoryFlags,
    setDescriptionSummary,
    setPathFilters,
    setBaseBranches,
    setSkipRules,
    createPreview,
    cancel,
    retry,
    continueReview,
    runNext,
    flushProgress,
    recover,
    pollOnce,
  }
}

export type Rook = ReturnType<typeof makeRook>
