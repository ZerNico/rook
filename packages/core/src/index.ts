export type {
  CodeHost,
  CommandKind,
  FindingThread,
  HostCommand,
  HostWrite,
  HostProgress,
  OpenPullRequest,
  ProgressDelivery,
  ProgressReceipt,
  PublishReceipt,
  ProgressChannel,
  StaleReason,
  ThreadGuard,
  ThreadReply,
  ThreadHistory,
  ThreadMessage,
  WebhookRequest,
  WebhookVerdict,
  WebhookWake,
  WriteDelivery,
  WriteReceipt,
} from './code-host'
export * from './model-limits'
export * from './coverage-gap'
export {
  earlierConcern,
  hasSeparateScenario,
  proposalGroups,
  withoutCoverageWarning,
} from './review-output'
export * from './suggestion'
export * from './github-app'
export { groupWalkthrough, type ChangeGroup } from './walkthrough'
export * from './release-notes'
export * from './learnings'

// Derive the domain DTOs without making the CLI load runtime codecs.
// A few consumers build records incrementally, so their top-level keys stay mutable.
// oxlint-disable-next-line import/no-namespace -- type-only schema registry, no runtime dependency
import type * as Schemas from './schemas'
type Wire = typeof Schemas
type Mutable<T> = { -readonly [K in keyof T]: T[K] }
type RecordOf<K extends keyof Wire> = Mutable<Wire[K]['Type']>
export type Phase = Wire['Phase']['Type']
export type Severity = Wire['Severity']['Type']
export type Finding = RecordOf<'Finding'>
export type ReviewStage = Wire['ReviewStage']['Type']
export type ReviewStopCode = Wire['ReviewStopCode']['Type']
export type StageUsage = RecordOf<'StageUsage'>
export type ReviewDiagnostics = RecordOf<'ReviewDiagnostics'>
export type ChangeMap = RecordOf<'ChangeMap'>
export type FollowUp = RecordOf<'FollowUp'>
export type ReviewResult = RecordOf<'ReviewResult'>
export type Progress = RecordOf<'Progress'>
export type Activity = RecordOf<'Activity'>
export type Repository = RecordOf<'Repository'>
export type PullRequest = RecordOf<'PullRequest'>
export type PullStatus = RecordOf<'PullStatus'>
export type ReviewSeries = RecordOf<'ReviewSeries'>
export type ThreadOutcome = RecordOf<'ThreadOutcome'>
export type Review = RecordOf<'Review'>
export type AppliedLearning = RecordOf<'AppliedLearning'>
export type Learning = RecordOf<'Learning'>
export type LearningList = RecordOf<'LearningList'>
export type ThreadReplyActivity = RecordOf<'ThreadReplyActivity'>
export type ThreadReplies = RecordOf<'ThreadReplies'>
export type Provider = RecordOf<'Provider'>
export type Status = RecordOf<'Status'>
export type RepositoryDefaults = RecordOf<'RepositoryDefaults'>
export type ProviderCheck = RecordOf<'ProviderCheck'>
export type ArchivePage = RecordOf<'ArchivePage'>
export type Snapshot = RecordOf<'Snapshot'>
export type Publication = RecordOf<'Publication'>
export type ReviewSettings = RecordOf<'ReviewSettings'>
export type ReviewLimits = { [K in keyof ReviewSettings]: number }
export const limitRanges = {
  wallSeconds: [10, 3600],
  maxRequests: [1, 240],
  maxToolCalls: [1, 400],
  maxFindings: [1, 30],
  maxFiles: [1, 500],
  maxTokens: [1000, 4_000_000],
  investigators: [1, 2],
} as const satisfies Record<keyof ReviewLimits, readonly [number, number]>
