// One contract for the Node handlers, browser client and OpenAPI. No server services here.
import { Schema as S, SchemaGetter as Getter } from 'effect'
import {
  HttpApi,
  HttpApiEndpoint as Endpoint,
  HttpApiGroup as Group,
  HttpApiSchema,
  OpenApi,
} from 'effect/http-api'
import {
  Status,
  Snapshot,
  ArchivePage,
  ReviewSettings,
  Review,
  Publication,
  Provider,
  ProviderCheck,
  Repository,
  RepositoryDefaults,
  PullRequest,
  PullStatus,
  Learning,
  LearningList,
  ThreadReplies,
} from '@rook/core/schemas'
import { GITHUB_LOGIN } from '@rook/core'

// Field-relative messages are safe for the server to expose. Effect's default
// formatted errors may contain submitted secrets, so never serialize them.
const stringMessage = { message: 'must be a string' }
const numberMessage = { message: 'must be a positive integer' }
const str = (max: number) =>
  S.String.annotate(stringMessage).check(S.isMaxLength(max, stringMessage))
const id = S.NonEmptyString.check(S.isMaxLength(200))
const params = { id }
const credentials = { username: str(64), password: str(256) }
export const Login = S.Struct(credentials)
export type Login = typeof Login.Type
export const Setup = S.Struct({ ...credentials, token: str(200) })
export type Setup = typeof Setup.Type
export const CreatePreview = S.Struct({
  repositoryId: str(200),
  providerId: str(200),
  headSha: str(64),
  number: S.Int.annotate(numberMessage).check(S.isGreaterThan(0, numberMessage)),
})
export type CreatePreview = typeof CreatePreview.Type
const optionalLimit = S.optionalKey(
  S.NullOr(S.Int).annotate({ message: 'must be an integer or null' }),
)
export const SaveProvider = S.Struct({
  id: S.optionalKey(str(200)),
  name: str(200),
  baseUrl: str(2000),
  model: str(400),
  apiKey: S.optionalKey(str(4096)),
  contextWindowTokens: optionalLimit,
  maxInputTokens: optionalLimit,
  maxOutputTokens: optionalLimit,
})
export type SaveProvider = typeof SaveProvider.Type
export const ConnectHost = S.Struct({
  provider: str(64),
  origin: str(512),
  account: str(200),
  credential: str(16_384),
})
export type ConnectHost = typeof ConnectHost.Type
export const StartRegistration = S.Struct({
  posting: S.Boolean.annotate({ message: 'must be a boolean' }),
  /** An organization login. Omitted, the App belongs to the signed-in GitHub account. */
  owner: S.optionalKey(
    S.String.annotate(stringMessage).check(
      S.isPattern(GITHUB_LOGIN, { message: 'must be a GitHub organization name' }),
    ),
  ),
  /** Where GitHub sends the browser back: the setup wizard or the Repositories page (default). */
  returnTo: S.optionalKey(
    S.Literals(['repositories', 'welcome']).annotate({
      message: 'must be repositories or welcome',
    }),
  ),
})
export type StartRegistration = typeof StartRegistration.Type
export const FinishRegistration = S.Struct({ code: str(100), state: str(100) })
export type FinishRegistration = typeof FinishRegistration.Type
export const ConnectGithub = S.Struct({ appId: str(20), privateKey: str(16_384) })
export type ConnectGithub = typeof ConnectGithub.Type
const flag = S.Boolean.annotate({ message: 'must be a boolean' })
export const PathFilters = S.Struct({
  pathFilters: S.mutable(S.Array(str(256))).check(S.isMaxLength(100)),
})
export type PathFilters = typeof PathFilters.Type
const skipTerms = S.mutable(S.Array(str(256))).check(S.isMaxLength(100))
export const SkipRules = S.Struct({ authors: skipTerms, titleKeywords: skipTerms })
export type SkipRules = typeof SkipRules.Type
export const RepositoryFlags = S.Struct({ enabled: flag, publish: flag })
/** An operator's edit of one learning. Only a pending learning can stay pending. */
export const LearningEdit = S.Struct({
  text: str(1600),
  path: S.NullOr(str(256)),
  state: S.Literals(['active', 'disabled', 'pending']).annotate({
    message: 'must be active, disabled or pending',
  }),
  /** The `updatedAt` of the copy being edited. A newer stored copy wins with a 409. */
  updatedAt: str(40),
})
export type LearningEdit = typeof LearningEdit.Type
export type RepositoryFlags = typeof RepositoryFlags.Type
const setting = S.optionalKey(S.NullOr(S.Int))
export const SettingsPatch = S.Struct({
  wallSeconds: setting,
  maxRequests: setting,
  maxToolCalls: setting,
  maxFindings: setting,
  maxFiles: setting,
  maxTokens: setting,
  investigators: setting,
})
export type SettingsPatch = typeof SettingsPatch.Type

// Keep the HTTP status as a discriminant on both sides, without duplicating
// (or trusting) it in the wire body. Never encode a cause or submitted payload.
const statuses = [400, 401, 403, 404, 409, 413, 415, 429, 500, 502, 503] as const
const FailureStatus = S.Literals(statuses)
const validStatus = S.is(FailureStatus)
export const ApiFailure = S.Struct({ status: FailureStatus, error: S.String })
export type ApiFailure = typeof ApiFailure.Type
export const isApiFailure = S.is(ApiFailure)
export function apiFailure(status: number, error: string): ApiFailure {
  return validStatus(status) ? { status, error } : { status: 500, error: 'Internal error' }
}
const failure = <N extends (typeof statuses)[number]>(status: N) =>
  S.Struct({ error: S.String }).pipe(
    S.decodeTo(S.Struct({ status: S.Literal(status), error: S.String }), {
      decode: Getter.transform(({ error }) => ({ status, error })),
      encode: Getter.transform(({ error }) => ({ error })),
    }),
    HttpApiSchema.status(status),
  )
const error = statuses.map(failure)
const empty = S.Struct({})

// SSE uses native EventSource for Last-Event-ID and automatic reconnect. Both
// ends use this schema rather than maintaining a second event union in React.
export const eventsPath = '/api/events'
export const EventFrame = S.Union([
  S.Struct({ type: S.Literal('review'), id: S.NonEmptyString }),
  S.Struct({ type: S.Literal('snapshot') }),
  S.Struct({ type: S.Literal('reset') }),
])
export type EventFrame = typeof EventFrame.Type

const api = Group.make('rook').add(
  Endpoint.get('status', '/api/status', { success: Status, error }),
  Endpoint.post('setup', '/api/setup', { payload: Setup, success: Status, error }),
  Endpoint.post('login', '/api/login', { payload: Login, success: Status, error }),
  Endpoint.post('logout', '/api/logout', { payload: empty, success: Status, error }),
  Endpoint.get('snapshot', '/api/snapshot', { success: Snapshot, error }),
  Endpoint.get('getSettings', '/api/settings', { success: ReviewSettings, error }),
  Endpoint.patch('updateSettings', '/api/settings', {
    payload: SettingsPatch,
    success: ReviewSettings,
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.get('pullStatus', '/api/reviews/:id/pull-status', {
    params,
    success: PullStatus,
    error,
  }),
  Endpoint.get('review', '/api/reviews/:id', { params, success: Review, error }),
  Endpoint.get('publication', '/api/reviews/:id/publication', {
    params,
    success: Publication,
    error,
  }),
  Endpoint.post('publishReview', '/api/reviews/:id/publish', {
    params,
    payload: S.Struct({ confirmation: S.String.check(S.isPattern(/^[a-f0-9]{64}$/)) }),
    success: Review,
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.post('createPreview', '/api/reviews', {
    payload: CreatePreview,
    success: Review,
    error,
  }),
  Endpoint.post('cancel', '/api/reviews/:id/cancel', {
    params,
    payload: empty,
    success: Review,
    error,
  }),
  // Older clients may still send the removed `maxTotalTokens`; it is ignored.
  Endpoint.post('continueReview', '/api/reviews/:id/continue', {
    params,
    payload: S.Struct({}),
    success: Review,
    error,
  }),
  Endpoint.post('retry', '/api/reviews/:id/retry', {
    params,
    payload: empty,
    success: Review,
    error,
  }),
  Endpoint.post('saveProvider', '/api/providers', {
    payload: SaveProvider,
    success: Provider,
    error,
  }),
  Endpoint.delete('deleteProvider', '/api/providers/:id', {
    params,
    payload: empty,
    success: S.Struct({ ok: S.Literal(true) }),
    error,
  }),
  Endpoint.post('setDefaultProvider', '/api/providers/:id/default', {
    params,
    payload: empty,
    success: Provider,
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.get('repositoryReviews', '/api/repositories/:id/reviews', {
    params,
    query: { q: S.optionalKey(str(200)), after: S.optionalKey(id) },
    success: ArchivePage,
    error,
  }),
  Endpoint.post('testProvider', '/api/providers/:id/test', {
    params,
    payload: empty,
    success: S.mutable(S.Array(ProviderCheck)),
    error,
  }),
  Endpoint.post('connectHost', '/api/host', {
    payload: ConnectHost,
    success: S.Struct({ slug: S.String }),
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.post('syncHostRepositories', '/api/host/sync', {
    payload: empty,
    success: S.mutable(S.Array(Repository)),
    error,
  }),
  Endpoint.get('getRepositoryDefaults', '/api/repository-defaults', {
    success: RepositoryDefaults,
    error,
  }),
  Endpoint.put('setRepositoryDefaults', '/api/repository-defaults', {
    payload: RepositoryDefaults,
    success: RepositoryDefaults,
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  // Generates or rotates the webhook secret and points the host's webhook at this origin.
  Endpoint.post('enableHostWebhook', '/api/host/webhook', {
    payload: empty,
    success: S.Struct({ url: S.String }),
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  // GitHub App manifest flow: the browser POSTs `manifest` to `url`, GitHub returns code + state.
  Endpoint.post('startGithubRegistration', '/api/github/registration', {
    payload: StartRegistration,
    success: S.Struct({ url: S.String, manifest: S.String, webhook: S.Boolean }),
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.post('finishGithubRegistration', '/api/github/registration/complete', {
    payload: FinishRegistration,
    success: S.Struct({ slug: S.String }),
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.post('connectGithub', '/api/github', {
    payload: ConnectGithub,
    success: S.Struct({ slug: S.String }),
    error,
  }),
  Endpoint.post('syncRepositories', '/api/github/sync', {
    payload: empty,
    success: S.mutable(S.Array(Repository)),
    error,
  }),
  Endpoint.patch('setBaseBranches', '/api/repositories/:id/base-branches', {
    params,
    payload: S.Struct({
      baseBranches: S.NullOr(S.mutable(S.Array(str(256))).check(S.isMaxLength(32))),
    }),
    success: Repository,
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.patch('setPathFilters', '/api/repositories/:id/path-filters', {
    params,
    payload: PathFilters,
    success: Repository,
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.patch('setSkipRules', '/api/repositories/:id/skip-rules', {
    params,
    payload: SkipRules,
    success: Repository,
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.get('pulls', '/api/repositories/:id/pulls', {
    params,
    success: S.mutable(S.Array(PullRequest)),
    error,
  }),
  Endpoint.patch('setDescriptionSummary', '/api/repositories/:id/description-summary', {
    params,
    payload: S.Struct({ descriptionSummary: flag, summaryDisabled: S.optionalKey(flag) }),
    success: Repository,
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.patch('setRepositoryProgress', '/api/repositories/:id/progress', {
    params,
    payload: S.Struct({ progressChecks: flag, progressComment: flag }),
    success: Repository,
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.patch('setThreadResolution', '/api/repositories/:id/thread-resolution', {
    params,
    payload: S.Struct({ resolveAddressed: flag }),
    success: Repository,
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.patch('setReplyInThreads', '/api/repositories/:id/thread-replies', {
    params,
    payload: S.Struct({ replyInThreads: flag }),
    success: Repository,
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.patch('setApproveLearnings', '/api/repositories/:id/learning-approval', {
    params,
    payload: S.Struct({ approveLearnings: flag }),
    success: Repository,
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.get('threadReplies', '/api/repositories/:id/thread-replies', {
    params,
    success: ThreadReplies,
    error,
  }),
  Endpoint.get('learnings', '/api/repositories/:id/learnings', {
    params,
    success: LearningList,
    error,
  }),
  Endpoint.patch('updateLearning', '/api/repositories/:id/learnings/:learningId', {
    params: { id, learningId: id },
    payload: LearningEdit,
    success: Learning,
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.delete('deleteLearning', '/api/repositories/:id/learnings/:learningId', {
    params: { id, learningId: id },
    payload: empty,
    success: S.Struct({ ok: S.Literal(true) }),
    error,
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  Endpoint.patch('setRepositoryFlags', '/api/repositories/:id', {
    params,
    payload: RepositoryFlags,
    success: Repository,
    error,
  }),
)
export const RookApi = HttpApi.make('RookApi')
  .add(api)
  .annotate(OpenApi.Title, 'Rook API')
  .annotate(OpenApi.Version, '0.1.0')
  .annotate(
    OpenApi.Description,
    'Same-origin JSON API. A session or trusted proxy is required except for status and authentication. Mutations require a same-origin request and a JSON object. Live invalidations use the separate authenticated /api/events stream.',
  )
