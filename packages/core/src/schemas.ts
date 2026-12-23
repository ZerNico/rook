// Browser-safe response schemas. Keep them on their own subpath: the repository
// tools only need the domain types, not the HTTP or schema runtimes.
import { Schema as S } from 'effect'

const list = <A extends S.Top>(item: A) => S.mutable(S.Array(item))
const count = S.Int.check(S.isGreaterThanOrEqualTo(0))
const optionalString = S.optionalKey(S.String)
const optionalCount = S.optionalKey(count)
const tokens = S.NullOr(count)

export const Phase = S.Literals([
  'queued',
  'preparing',
  'investigating',
  'verifying',
  'publishing',
  'completed',
  'incomplete',
  'failed',
  'cancelled',
  'superseded',
])
export const Severity = S.Literals(['major', 'minor', 'critical'])
export const Finding = S.Struct({
  path: S.String,
  line: S.Int,
  title: S.String,
  severity: Severity,
  explanation: S.String,
  failureScenario: S.String,
  evidence: list(S.String),
  suggestion: optionalString,
  /**
   * A checked, committable edit: `before` is the exact current text of the added lines that end
   * at `line`, `after` replaces them. Rook never applies it.
   */
  replacement: S.optionalKey(S.Struct({ before: list(S.String), after: list(S.String) })),
  /**
   * Present and true when the verifier found the trigger of the proposed issue wrong and
   * confirmed another one for the same line. `failureScenario` and `explanation` are then the
   * verifier's. Absent otherwise, and in findings stored before this was recorded.
   */
  triggerCorrected: S.optionalKey(S.Literal(true)),
})
export const ReviewStage = S.Literals(['investigation', 'synthesis', 'verification'])
export const ReviewStopCode = S.Literals([
  'requests',
  'tokens',
  'tools',
  'time',
  'turns',
  'output',
  'context',
  'verifications',
  'coverage',
  'provider',
  'invalid-output',
  'budget-reserve',
  'needs-context',
  'rounds',
  'no-progress',
  'context-unavailable',
])
// Exact totals stay null when a request lacks usage. Subtotals are lower bounds
// for display only, never authorization to queue another paid pass.
const reported = S.Struct({ inputTokens: count, outputTokens: count, missingRequests: count })
const usage = {
  inputTokens: tokens,
  outputTokens: tokens,
  toolCalls: count,
  reported: S.optionalKey(reported),
}
export const StageUsage = S.Struct({
  reported: S.mutableKey(S.optionalKey(reported)),
  inputTokens: S.mutableKey(tokens),
  outputTokens: S.mutableKey(tokens),
  toolCalls: S.mutableKey(count),
  requests: S.mutableKey(count),
})
export const ReviewDiagnostics = S.Struct({
  stages: S.Struct({ investigation: StageUsage, synthesis: StageUsage, verification: StageUsage }),
  stops: list(S.Struct({ stage: ReviewStage, code: ReviewStopCode })),
})
export const ReviewCoverage = S.Struct({
  groupsPlanned: count,
  groupsCompleted: count,
  filesPlanned: count,
  filesCompleted: count,
  changedLines: count,
  reviewedLines: count,
  contextRetries: count,
  contextWindowTokens: count,
  /** Possible issues that could not be verified. Absent on older results. */
  unverified: optionalCount,
  /** Lines carried forward unchanged from an earlier review, included in both line counts. */
  reusedLines: optionalCount,
})
export const ChangeMap = S.Struct({
  files: count,
  links: count,
  contracts: list(S.String),
  areas: list(S.Struct({ path: S.String, files: count })),
})
export const FollowUp = S.Struct({
  previousId: S.String,
  head: S.String,
  changedFiles: count,
  impactedFiles: count,
  reusedFiles: count,
  findings: list(
    S.Struct({
      path: S.String,
      line: S.Int,
      title: S.String,
      status: S.Literals(['new', 'still-present', 'addressed', 'outdated', 'unconfirmed']),
      /** Plain words on why Rook could not tell whether an earlier finding was fixed. */
      reason: optionalString,
      // Carried so the next push can recheck the same failure. Never sent to GitHub.
      explanation: optionalString,
      failureScenario: optionalString,
    }),
  ),
})
export const ReviewResult = S.Struct({
  summaryPlacement: S.optionalKey(S.Literals(['description', 'walkthrough', 'off'])),
  /** Description text the summary may replace, from trusted policy. Absent on older results. */
  summaryPlaceholder: optionalString,
  changeMap: S.optionalKey(ChangeMap),
  followUp: S.optionalKey(FollowUp),
  diagnostics: S.optionalKey(ReviewDiagnostics),
  coverage: S.optionalKey(ReviewCoverage),
  summary: S.String,
  walkthrough: list(S.Struct({ path: S.String, description: S.String })),
  findings: list(Finding),
  rejected: list(S.Struct({ title: S.String, reason: S.String })),
  /** `lines` counts changed lines of that path that earned no coverage. Absent on older results. */
  skipped: list(S.Struct({ path: S.String, reason: S.String, lines: optionalCount })),
  complete: S.Boolean,
  usage: S.Struct(usage),
})
const progress = {
  files: S.optionalKey(S.Struct({ completed: count, total: count })),
  phase: Phase,
  message: S.String,
  tool: optionalString,
  path: optionalString,
  completed: optionalCount,
  total: optionalCount,
}
export const Progress = S.Struct(progress)
export const Activity = S.Struct({ ...progress, at: S.String, id: count })
export const Repository = S.Struct({
  automaticSince: optionalString,
  baseBranches: S.optionalKey(list(S.String)),
  progressChecks: S.optionalKey(S.Boolean),
  progressComment: S.optionalKey(S.Boolean),
  summaryDisabled: S.optionalKey(S.Boolean),
  descriptionSummary: S.optionalKey(S.Boolean),
  id: S.String,
  fullName: S.String,
  installationId: S.optionalKey(count),
  enabled: S.Boolean,
  publish: S.Boolean,
  pathFilters: S.optionalKey(list(S.String)),
  /** Operator skip rules for automatic reviews, added to the repository's own lists. */
  skipAuthors: S.optionalKey(list(S.String)),
  skipTitleKeywords: S.optionalKey(list(S.String)),
  /** Absent means on. Only applies to automatic publishing. */
  resolveAddressed: S.optionalKey(S.Boolean),
  /** Absent means on. Rook answers people in its own review threads. Publishing only. */
  replyInThreads: S.optionalKey(S.Boolean),
  /** New learnings wait for approval in Rook before reviews use them. Absent means off. */
  approveLearnings: S.optionalKey(S.Boolean),
})
// Mutable GitHub metadata is not the pinned revision in a review record.
const authorId = S.optionalKey(S.Int.check(S.isGreaterThan(0)))
export const PullStatus = S.Struct({
  state: S.Literals(['open', 'closed', 'merged', 'draft']),
  mergeable: S.optionalKey(S.Boolean),
  authorId,
  headSha: S.String,
  baseSha: S.String,
})
export const PullRequest = S.Struct({
  defaultBranch: optionalString,
  labels: S.optionalKey(list(S.String)),
  // Immutable creation time on the host. Absent on older saved reviews.
  createdAt: optionalString,
  authorId,
  number: count,
  title: S.String,
  author: S.String,
  draft: S.Boolean,
  base: S.String,
  head: S.String,
  headSha: S.String,
  baseSha: S.String,
  fork: S.Boolean,
  url: S.String,
})
// Only progress and links cross the wire; the file cursor stays in the worker.
export const ReviewSeries = S.Struct({
  pass: S.Int.check(S.isGreaterThan(0)),
  previousId: optionalString,
  nextId: optionalString,
  completedFiles: count,
  totalFiles: count,
  reviewedLines: count,
  priorFindings: count,
  canContinue: S.Boolean,
})
/**
 * What Rook did on GitHub for an earlier finding this run verified as fixed. `index` points into
 * `result.followUp.findings`. Last observed state, not a live check.
 */
export const ThreadOutcome = S.Struct({
  index: count,
  state: S.Literals(['waiting', 'resolved', 'replied', 'open', 'unconfirmed']),
  /** A short code for why, such as `disputed`, `reopened`, `denied` or `paused`. */
  reason: optionalString,
})
/** A learning a review included, as it read when the review ran. */
export const AppliedLearning = S.Struct({
  id: S.String,
  text: S.String,
  path: S.NullOr(S.String),
})
export const Review = S.Struct({
  /** Detail only. Learnings this review sent to the model, as they read then. */
  learnings: S.optionalKey(list(AppliedLearning)),
  /** A maintainer paused automatic reviews of this pull request. */
  paused: S.optionalKey(S.Boolean),
  /** Detail only. */
  threads: S.optionalKey(list(ThreadOutcome)),
  repositoryId: optionalString,
  series: S.optionalKey(ReviewSeries),
  id: S.String,
  repo: S.String,
  pr: PullRequest,
  phase: Phase,
  createdAt: S.String,
  updatedAt: S.String,
  preview: S.Boolean,
  model: S.String,
  error: optionalString,
  result: S.optionalKey(ReviewResult),
  activity: list(Activity),
  diff: optionalString,
  policy: S.optionalKey(list(S.String)),
})
const limits = {
  contextWindowTokens: optionalCount,
  maxInputTokens: optionalCount,
  maxOutputTokens: optionalCount,
}
export const ModelLimits = S.Struct(limits)
export const Provider = S.Struct({
  ...limits,
  detectedLimits: S.optionalKey(ModelLimits),
  id: S.String,
  name: S.String,
  baseUrl: S.String,
  model: S.String,
  hasKey: S.Boolean,
})
export const Status = S.Struct({
  auth: S.Literals(['setup', 'anonymous', 'authenticated']),
  username: optionalString,
  host: S.optionalKey(
    S.Struct({
      provider: S.String,
      origin: S.String,
      account: S.String,
      slug: S.String,
      /** Webhook wake-ups are set up. The shared secret never leaves the server. */
      webhook: S.optionalKey(S.Struct({ url: S.String, lastDeliveryAt: optionalString })),
      /** The host refused a status check for lack of permission. Cleared by a later success. */
      checksDenied: S.optionalKey(S.Boolean),
    }),
  ),
  github: S.optionalKey(S.Struct({ appId: S.String, slug: S.String })),
  mode: S.Literals(['local', 'trusted-proxy']),
})
// Applied once, when a repository is first discovered. Resync never changes existing settings.
export const RepositoryDefaults = S.Struct({
  mode: S.Literals(['manual', 'private', 'publish']),
  summary: S.Literals(['description', 'comment', 'disabled']),
})
export const ProviderCheck = S.Struct({ name: S.String, ok: S.Boolean, detail: optionalString })
// Narrow projection for searching all saved reviews, not just the inbox window.
export const ArchivePage = S.Struct({
  items: list(
    S.Struct({
      id: S.String,
      pr: PullRequest,
      model: S.String,
      phase: Phase,
      createdAt: S.String,
      preview: S.Boolean,
      pass: optionalCount,
      findings: optionalCount,
      publicationIssue: S.Boolean,
    }),
  ),
  next: optionalString,
  /**
   * What became of the comments Rook posted in the last `days`. Only on the first page without a
   * search, and only once Rook posted something. `fixed` needs a verified fix, so it is a lower bound.
   */
  fixes: S.optionalKey(S.Struct({ days: count, posted: count, fixed: count, open: count })),
})
/**
 * Review guidance a maintainer taught Rook in a review thread. `pending` waits for approval in Rook
 * and isn't used yet. `path` is a repository glob, null for the whole repository.
 */
export const Learning = S.Struct({
  id: S.String,
  text: S.String,
  path: S.NullOr(S.String),
  state: S.Literals(['active', 'pending', 'disabled']),
  author: S.String,
  source: S.Struct({ number: count, url: optionalString }),
  createdAt: S.String,
  updatedAt: S.String,
  /** Reviews that included it so far. */
  reviews: count,
})
export const LearningList = S.Struct({ items: list(Learning) })
/** One answer Rook gave, or tried to give, in a review thread. No text from GitHub or the model. */
export const ThreadReplyActivity = S.Struct({
  id: S.String,
  number: count,
  url: optionalString,
  at: S.String,
  state: S.Literals(['queued', 'running', 'answered', 'failed', 'skipped', 'limited']),
  /** A short code for why, such as `provider`, `budget`, `resolved` or `rate-limit`. */
  reason: optionalString,
  requests: count,
  toolCalls: count,
  inputTokens: tokens,
  outputTokens: tokens,
  learning: S.Boolean,
})
/** Recent answers on one repository and what they used, kept apart from review usage. */
export const ThreadReplies = S.Struct({
  items: list(ThreadReplyActivity),
  /** The last 30 days. Token totals are null when a provider didn't report every request. */
  totals: S.Struct({
    replies: count,
    requests: count,
    inputTokens: tokens,
    outputTokens: tokens,
  }),
})
export const Snapshot = S.Struct({
  cursor: count,
  reviews: list(Review),
  repositories: list(Repository),
  providers: list(Provider),
})
export const Publication = S.Struct({
  description: optionalString,
  /** The description section is written only where the author left a summary placeholder. */
  descriptionAtPlaceholder: S.optionalKey(S.Boolean),
  /** Present only on an eligible, saved plan; never accepts a client-authored review. */
  confirmation: optionalString,
  passes: optionalCount,
  body: S.String,
  /** `startLine` marks a multi-line comment, which a committable suggestion can be. */
  comments: list(
    S.Struct({ path: S.String, line: S.Int, startLine: S.optionalKey(S.Int), body: S.String }),
  ),
})
const setting = S.Struct({
  value: count,
  source: S.Literals(['default', 'database', 'file', 'environment']),
})
export const ReviewSettings = S.Struct({
  wallSeconds: setting,
  maxRequests: setting,
  maxToolCalls: setting,
  maxFindings: setting,
  maxFiles: setting,
  maxTokens: setting,
  investigators: setting,
})
