/* eslint-disable quality/no-unsafe-dictionary-type -- synthetic GitHub JSON payloads */
import { createHash } from 'node:crypto'
import type { Finding, PullRequest, Repository, Review, ReviewResult } from '@rook/core'
import { GitHubError, HttpError } from '../src/errors'
import { isRec } from '../src/validate'
import type { Params, ParamValue, RawResponse, Scope, Transport } from '../src/transport'

// Everything here is synthetic. No real repository, user, token or key is involved.

export const FAKE_KEY =
  '-----BEGIN PRIVATE KEY-----\nc3ludGhldGljLW5vdC1hLXJlYWwta2V5\n-----END PRIVATE KEY-----'
export const CONFIG = { appId: '12345', privateKey: FAKE_KEY }
export const SLUG = 'rook-test-app'
export const BOT = `${SLUG}[bot]`
export const FAKE_TOKEN = 'ghs_syntheticInstallationToken0000000000'
export const HEAD = 'a'.repeat(40)
export const BASE = 'b'.repeat(40)

export const REPO: Repository = {
  id: '900',
  fullName: 'acme/widgets',
  installationId: 77,
  enabled: true,
  publish: true,
}

export interface Call {
  scope: Scope
  route: string
  params: Params
  headers: Record<string, string>
}

interface Rule {
  match: (call: Call) => boolean
  times: number
  error: HttpError
  /** Apply the write first and then fail, like a lost response. */
  afterApply: boolean
}

export function user(login: string, type = 'User'): Record<string, unknown> {
  return { login, type, id: 1 }
}

export function pullPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 5,
    state: 'open',
    draft: false,
    title: 'Add a thing',
    user: user('alice'),
    base: { ref: 'main', sha: BASE, repo: { id: 900, archived: false } },
    head: { ref: 'feature', sha: HEAD, repo: { id: 900 } },
    ...overrides,
  }
}

function ok(data: unknown, headers: Record<string, string> = {}): RawResponse {
  return { status: 200, headers, data }
}

function commentBodies(value: ParamValue): Array<string> {
  if (!Array.isArray(value)) {
    return []
  }
  return value.flatMap((item: ParamValue) =>
    typeof item === 'object' && item !== null && 'body' in item && typeof item.body === 'string'
      ? [item.body]
      : [],
  )
}

/** Await a promise that must reject with one of our errors, and return that error. */
export async function rejection(promise: Promise<unknown>): Promise<GitHubError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof GitHubError) {
      return error
    }
    throw error
  }
  throw new Error('expected the promise to reject')
}

export class FakeGitHub implements Transport {
  readonly calls: Array<Call> = []
  app: Record<string, unknown> = {
    id: 1,
    slug: SLUG,
    permissions: { metadata: 'read', contents: 'read', pull_requests: 'write' },
  }
  installations: Array<Record<string, unknown>> = [{ id: 77 }]
  installationRepos = new Map<number, Array<Record<string, unknown>>>([
    [77, [{ id: 900, full_name: 'acme/widgets', archived: false, disabled: false }]],
  ])
  pulls: Array<Record<string, unknown>> = [pullPayload()]
  files: Array<Record<string, unknown>> = []
  issueComments: Array<Record<string, unknown>> = []
  repoComments: Array<Record<string, unknown>> = []
  reviews: Array<Record<string, unknown>> = []
  reviewComments: Array<Record<string, unknown>> = []
  checkRuns: Array<Record<string, unknown>> = []
  /** Review threads as GraphQL shows them. Comments use GraphQL field names. */
  threads: Array<{
    id: string
    isResolved: boolean
    viewerCanReply?: boolean
    viewerCanResolve?: boolean
    comments: Array<Record<string, unknown>>
  }> = []
  /** GraphQL answers this instead of resolving (an error list, like GitHub with HTTP 200). */
  resolveErrors: Array<Record<string, unknown>> | undefined
  /** GraphQL repository database ID, if it should differ. */
  graphqlRepositoryId = 900
  roles = new Map<string, string>()
  hookConfig: Record<string, unknown> | undefined
  /** Answer for `POST /app-manifests/{code}/conversions`, keyed by code. */
  manifests = new Map<string, Record<string, unknown>>()
  remaining: number | undefined
  tokens = {
    minted: [] as Array<{ installationId: number; repositoryId: number }>,
    revoked: [] as Array<string>,
  }
  private nextId = 1000
  private rules: Array<Rule> = []

  fail(
    match: (call: Call) => boolean,
    error: HttpError,
    options: { times?: number; afterApply?: boolean } = {},
  ): void {
    this.rules.push({
      match,
      times: options.times ?? 1,
      error,
      afterApply: options.afterApply ?? false,
    })
  }

  writes(): Array<Call> {
    return this.calls.filter((call) => !call.route.startsWith('GET '))
  }

  count(route: string): number {
    return this.calls.filter((call) => call.route === route).length
  }

  async installationToken(installationId: number, repositoryId: number): Promise<string> {
    this.tokens.minted.push({ installationId, repositoryId })
    return FAKE_TOKEN
  }

  async revokeToken(token: string): Promise<void> {
    this.tokens.revoked.push(token)
  }

  async request(
    scope: Scope,
    route: string,
    params: Params,
    headers: Record<string, string>,
  ): Promise<RawResponse> {
    const call: Call = { scope, route, params, headers }
    this.calls.push(call)
    const rule = this.rules.find((r) => r.times > 0 && r.match(call))
    if (rule) {
      rule.times--
      if (rule.afterApply) {
        this.handle(call)
      }
      throw rule.error
    }
    const response = this.handle(call)
    if (this.remaining !== undefined) {
      response.headers['x-ratelimit-remaining'] = String(this.remaining)
      response.headers['x-ratelimit-reset'] = String(Math.floor(Date.now() / 1000) + 600)
    }
    return response
  }

  private page(data: Array<unknown>, params: Params): RawResponse {
    const perPage = Number(params.per_page ?? 30)
    const page = Number(params.page ?? 1)
    const slice = data.slice((page - 1) * perPage, page * perPage)
    const headers: Record<string, string> = {}
    if (page * perPage < data.length) {
      headers.link = `<https://api.github.com/x?page=${page + 1}>; rel="next"`
    }
    return { status: 200, headers, data: slice }
  }

  private etagged(call: Call, response: RawResponse): RawResponse {
    const etag = `"${createHash('sha1').update(JSON.stringify(response.data)).digest('hex')}"`
    response.headers.etag = etag
    if (call.headers['if-none-match'] === etag) {
      return { status: 304, headers: { etag }, data: undefined }
    }
    return response
  }

  private handle(call: Call): RawResponse {
    const { route, params } = call
    const num = (key: string) => Number(params[key])
    switch (route) {
      case 'GET /app':
        return this.etagged(call, ok(this.app))
      case 'GET /app/installations':
        return this.etagged(call, this.page(this.installations, params))
      case 'GET /installation/repositories': {
        const scope = call.scope
        const repos =
          scope.kind === 'installation'
            ? (this.installationRepos.get(scope.installationId) ?? [])
            : []
        const paged = this.page(repos, params)
        return this.etagged(call, {
          ...paged,
          data: { total_count: repos.length, repositories: paged.data },
        })
      }
      case 'GET /repos/{owner}/{repo}/pulls':
        return this.etagged(call, this.page(this.pulls, params))
      case 'GET /repos/{owner}/{repo}/pulls/{pull_number}': {
        const found = this.pulls.find((p) => p.number === num('pull_number'))
        if (!found) {
          throw new HttpError(404, 'Not Found')
        }
        return this.etagged(call, ok(found))
      }
      case 'PATCH /repos/{owner}/{repo}/pulls/{pull_number}': {
        const found = this.pulls.find((p) => p.number === num('pull_number'))
        if (!found) {
          throw new HttpError(404, 'Not found')
        }
        // Like GitHub, refuse conditional headers on this unsafe request.
        if (call.headers['if-match'] || call.headers['if-none-match']) {
          throw new HttpError(400, 'Bad Request')
        }
        found.body = String(params.body)
        return ok(found)
      }
      case 'GET /repos/{owner}/{repo}/pulls/{pull_number}/files':
        return this.page(this.files, params)
      case 'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews':
        return this.page(this.reviews, params)
      case 'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments':
        // Comments that name their pull request only show up on that one.
        return this.page(
          this.reviewComments.filter(
            (c) =>
              typeof c.pull_request_url !== 'string' ||
              c.pull_request_url.endsWith(`/pulls/${String(params.pull_number)}`),
          ),
          params,
        )
      case 'GET /repos/{owner}/{repo}/pulls/comments':
        return this.etagged(call, this.page(this.reviewComments, params))
      case 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments':
        return this.page(this.issueComments, params)
      case 'GET /repos/{owner}/{repo}/issues/comments':
        return this.etagged(call, this.page(this.repoComments, params))
      case 'GET /repos/{owner}/{repo}/collaborators/{username}/permission': {
        const role = this.roles.get(String(params.username))
        if (!role) {
          throw new HttpError(404, 'Not Found')
        }
        return ok({ permission: role === 'maintain' ? 'write' : role, role_name: role })
      }
      case 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments': {
        const comment = { id: this.nextId++, user: user(BOT, 'Bot'), body: String(params.body) }
        this.issueComments.push(comment)
        return { status: 201, headers: {}, data: comment }
      }
      case 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}': {
        const comment = this.issueComments.find((c) => c.id === params.comment_id)
        if (!comment) {
          throw new HttpError(404, 'Not Found')
        }
        comment.body = String(params.body)
        return ok(comment)
      }
      case 'POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews': {
        const id = this.nextId++
        this.reviews.push({
          id,
          user: user(BOT, 'Bot'),
          body: String(params.body),
          commit_id: params.commit_id,
        })
        for (const body of commentBodies(params.comments)) {
          this.reviewComments.push({
            id: this.nextId++,
            user: user(BOT, 'Bot'),
            body,
            pull_request_review_id: id,
          })
        }
        return { status: 200, headers: {}, data: { id } }
      }
      case 'GET /repos/{owner}/{repo}/commits/{ref}/check-runs': {
        const runs = this.checkRuns.filter(
          (c) =>
            c.head_sha === params.ref &&
            (params.check_name === undefined || c.name === params.check_name) &&
            (params.app_id === undefined ||
              (typeof c.app === 'object' &&
                c.app !== null &&
                'id' in c.app &&
                c.app.id === params.app_id)),
        )
        const paged = this.page(runs, params)
        return { ...paged, data: { total_count: runs.length, check_runs: paged.data } }
      }
      case 'POST /repos/{owner}/{repo}/check-runs': {
        const { owner: _o, repo: _r, ...fields } = params
        const run = { id: this.nextId++, app: { id: this.app.id }, ...fields }
        this.checkRuns.push(run)
        return { status: 201, headers: {}, data: run }
      }
      case 'PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}': {
        const run = this.checkRuns.find((c) => c.id === params.check_run_id)
        if (!run) {
          throw new HttpError(404, 'Not Found')
        }
        const { owner: _o, repo: _r, check_run_id: _id, ...fields } = params
        Object.assign(run, fields)
        return ok(run)
      }
      case 'POST /graphql': {
        const query = String(params.query)
        const variables = isRec(params.variables) ? params.variables : {}
        if (query.startsWith('mutation RookResolve')) {
          if (this.resolveErrors) {
            return ok({ data: { resolveReviewThread: null }, errors: this.resolveErrors })
          }
          const thread = this.threads.find((t) => t.id === variables.id)
          if (!thread) {
            return ok({ data: null, errors: [{ type: 'NOT_FOUND' }] })
          }
          thread.isResolved = true
          return ok({
            data: { resolveReviewThread: { thread: { id: thread.id, isResolved: true } } },
          })
        }
        const start = typeof variables.after === 'string' ? Number(variables.after) : 0
        const page = this.threads.slice(start, start + 50)
        return ok({
          data: {
            repository: {
              databaseId: this.graphqlRepositoryId,
              pullRequest: {
                number: variables.number,
                reviewThreads: {
                  pageInfo: {
                    endCursor: String(start + 50),
                    hasNextPage: start + 50 < this.threads.length,
                  },
                  nodes: page.map((t) => ({
                    id: t.id,
                    isResolved: t.isResolved,
                    viewerCanReply: t.viewerCanReply ?? true,
                    viewerCanResolve: t.viewerCanResolve ?? true,
                    root: { nodes: t.comments.slice(0, 1) },
                    recent: { nodes: t.comments.slice(-50) },
                  })),
                },
              },
            },
          },
        })
      }
      case 'POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies': {
        const thread = this.threads.find(
          (t) => String(t.comments[0]?.fullDatabaseId) === String(params.comment_id),
        )
        if (!thread) {
          throw new HttpError(404, 'Not Found')
        }
        const id = this.nextId++
        const reply = {
          id,
          user: user(BOT, 'Bot'),
          body: String(params.body),
          in_reply_to_id: params.comment_id,
        }
        this.reviewComments.push(reply)
        thread.comments.push({
          fullDatabaseId: String(id),
          createdAt: new Date().toISOString(),
          body: reply.body,
          author: { __typename: 'Bot', login: SLUG },
        })
        return { status: 201, headers: {}, data: reply }
      }
      case 'PATCH /app/hook/config': {
        // Like Octokit, a top-level `url` would replace the request address.
        const body = params.data
        if ('url' in params || !isRec(body)) {
          throw new HttpError(400, 'Body must be sent as data')
        }
        this.hookConfig = { ...body }
        return ok({ url: body.url, content_type: body.content_type, insecure_ssl: '0' })
      }
      case 'POST /app-manifests/{code}/conversions': {
        const found = this.manifests.get(String(params.code))
        if (!found) {
          throw new HttpError(404, 'Not Found')
        }
        // A code works once.
        this.manifests.delete(String(params.code))
        return { status: 201, headers: {}, data: found }
      }
      default:
        throw new HttpError(404, `fake: unhandled route ${route}`)
    }
  }
}

export function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    path: 'src/a.ts',
    line: 2,
    title: 'Lookup returns null on a miss',
    severity: 'major',
    explanation: 'The lookup now returns `null`; the caller dereferences it.',
    failureScenario: 'Calling `get("missing")` throws a TypeError.',
    evidence: ['src/a.ts:2', 'src/caller.ts:9'],
    ...overrides,
  }
}

export function result(overrides: Partial<ReviewResult> = {}): ReviewResult {
  return {
    summary: 'Changes the lookup helper.',
    walkthrough: [{ path: 'src/a.ts', description: 'Return null on a miss' }],
    findings: [],
    rejected: [],
    skipped: [],
    complete: true,
    usage: { inputTokens: 1, outputTokens: 1, toolCalls: 0 },
    ...overrides,
  }
}

export const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 111..222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,4 @@',
  ' export function get(k: string) {',
  '+  return table.get(k) ?? null',
  '-  return table.get(k)',
  ' }',
  '+export const x = 1',
  '',
].join('\n')

export const PATCH = [
  '@@ -1,3 +1,4 @@',
  ' export function get(k: string) {',
  '+  return table.get(k) ?? null',
  '-  return table.get(k)',
  ' }',
  '+export const x = 1',
].join('\n')

export function pr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 5,
    title: 'Add a thing',
    author: 'alice',
    draft: false,
    base: 'main',
    head: 'feature',
    headSha: HEAD,
    baseSha: BASE,
    fork: false,
    url: 'https://github.com/acme/widgets/pull/5',
    ...overrides,
  }
}

export function review(overrides: Partial<Review> = {}): Review {
  return {
    id: 'run_1',
    repo: 'acme/widgets',
    pr: pr(),
    phase: 'completed',
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:00:00.000Z',
    preview: false,
    model: 'test-model',
    result: result(),
    activity: [],
    diff: DIFF,
    ...overrides,
  }
}

import { createGitHub } from '../src/api'
import type { GitHubApi } from '../src/api'
import type { Deps } from '../src/context'

/** An API instance backed by `fake`, with no real sleeping and no write spacing. */
export function setup(
  fake: FakeGitHub = new FakeGitHub(),
  overrides: Partial<Deps> = {},
): { fake: FakeGitHub; api: GitHubApi; sleeps: Array<number> } {
  const sleeps: Array<number> = []
  const api = createGitHub({
    transportFactory: () => fake,
    anonymousTransport: () => fake,
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    client: { writeSpacingMs: 0, retryBaseMs: 1 },
    ...overrides,
  })
  return { fake, api, sleeps }
}

/**
 * An unfinished automatic review that may be posted with a gap: 7 of 10 changed lines checked,
 * one verified finding, one possible issue left unverified.
 */
export function gapResult(overrides: Partial<ReviewResult> = {}): ReviewResult {
  return result({
    complete: false,
    findings: [finding()],
    rejected: [{ title: 'Maybe', reason: 'Not verified because the time limit was reached' }],
    skipped: [
      {
        path: 'src/stuck.ts',
        reason: 'not reviewed: more context was needed and the planned tool rounds were used up',
        lines: 2,
      },
      {
        path: 'src/flaky.ts',
        reason: 'not reviewed: Provider said https://gateway.example.invalid/v1 failed',
        lines: 1,
      },
      { path: 'vendor/lib.js', reason: 'excluded: vendored code' },
    ],
    coverage: {
      groupsPlanned: 3,
      groupsCompleted: 1,
      filesPlanned: 3,
      filesCompleted: 1,
      changedLines: 10,
      reviewedLines: 7,
      contextRetries: 0,
      contextWindowTokens: 32_768,
      unverified: 1,
    },
    diagnostics: {
      stages: {
        investigation: { requests: 4, toolCalls: 2, inputTokens: 10, outputTokens: 5 },
        synthesis: { requests: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
        verification: { requests: 2, toolCalls: 1, inputTokens: 10, outputTokens: 5 },
      },
      stops: [
        { stage: 'investigation', code: 'needs-context' },
        { stage: 'investigation', code: 'rounds' },
      ],
    },
    ...overrides,
  })
}
