# @rook/github

Rook's GitHub boundary: a private GitHub App over Octokit, a credential-isolated way to get the
exact commits of a pull request, a pure publication preview, and a publisher that reconciles with
GitHub before it writes. It is server-side only (Node 24, system `git` 2.31+). `@rook/core` stays
browser-safe; this package depends on it for types only.

Everything is outbound except optional webhook verification: `verifyWebhook` checks a signed delivery and only says which repository to poll sooner. `configureWebhook` and `completeRegistration` set up the App's webhook and finish the App manifest flow. Reviewers never receive
credentials, and nothing here approves, blocks, pushes or edits code.

## Exports

These match `CONTRACT.md` exactly (all Promise-based except `publication`):

```ts
connect(config: AppConfig, fresh?: boolean): Promise<{ slug: string }>
repositories(config: AppConfig): Promise<Repository[]>            // enabled:false, publish:false
pulls(config: AppConfig, repo: Repository): Promise<PullRequest[]> // open PRs
withSnapshot<T>(config, repo, pr, signal: AbortSignal, run: (cwd: string) => Promise<T>): Promise<T>
publication(review: Review, descriptionSummary?: boolean): Publication                          // pure
publish(config: AppConfig, repo: Repository, review: Review, signDescription?: SignDescription, canCreateSummary?: () => Promise<boolean>): Promise<void>
pullStatus(config: AppConfig, repo: Repository, number: number): Promise<PullStatus>
publishOnce(config: AppConfig, repo: Repository, review: Review, approval: OneTimeApproval): Promise<void>
commands(config: AppConfig, repo: Repository, since: string): Promise<Array<{ id: string; number: number; createdAt: string }>>
reportProgress(config: AppConfig, repo: Repository, channel: 'check' | 'comment', progress: HostProgress, delivery: ProgressDelivery): Promise<ProgressReceipt>
```

`GitHubApi` is `CodeHost<AppConfig>` from `@rook/core`.

Extras the server may use: `AppConfig`, `CHECK_NAME`, `createGitHub(overrides?)` (an isolated instance, for example to
set `aliases: ['@rook']` or inject test doubles), `isReviewCommand`, and the error classes
`GitHubError`, `HttpError`, `RateLimitError` (has `retryAfterMs`), `StaleError`, `IneligibleError`,
`AmbiguousError`, `WriteError`. The default exports share one module-level instance; caches are keyed
by app id plus a digest of the private key.

## What each function does

**`connect`** calls `GET /app` with an app JWT, validates the slug and refuses an app that has write or
admin access beyond `pull_requests`/`issues` (for example `contents`, `administration`). The one
exception is optional `checks: write` (never `admin`), used only for live progress. Use a dedicated app.

**`repositories`** lists installations, skips suspended ones, then lists the repositories each
installation can access, skipping archived/disabled/malformed ones. Every repository starts with
automation off. If a repository appears under two installations, the first one wins.

**`pulls`** lists open PRs for one repository in a single paginated request with `ETag`
revalidation (`304` is free against the quota). `fork` is true when the head repository differs from
the base repository or no longer exists. The returned `url` is built from the validated repository
name, never copied from the payload. Responses for a different repository id are rejected.

**`withSnapshot`** re-reads the PR and refuses a head that moved or a PR that no longer belongs to the
repository, then fetches *exactly* `refs/pull/<n>/head` and the base SHA from the base repository into
a fresh bare repository, verifies both resolve to the expected commits, calls `run(cwd)` and always
deletes the directory.

- Inputs: the PR number must be a positive integer and both SHAs full lowercase 40-hex. The repository
  name, id and installation id are validated. Nothing from PR text (title, branch names, URL) is ever
  used as a URL, ref or option; the remote is always `https://github.com/<owner>/<name>.git`.
- Credentials: a token scoped to that one repository with `contents: read` is minted, passed to the
  single fetch process through its environment only (scoped to `https://github.com/`), and revoked
  before `run` starts. It is never in argv, a URL, a config file or the repository. Error text is
  scrubbed of it. `run` receives a path and nothing else.
- Isolation: git gets an allowlisted environment (`PATH`, proxy and CA variables) with an empty `HOME`,
  no system/global config, no prompts, `https` only, no redirects, no credential helpers, hooks
  disabled, an empty template directory, no tags or submodules, and `fsck` on received objects. No
  checkout, no worktree, no repository code or filters run.
- Not fetched from forks, ever. A fork PR is fetched from the base repository's PR ref.

**`publication`** turns a `Review` into the exact summary Markdown and inline comments, deterministically.

- A clean complete review says so; an incomplete one says it is *not* clean and has no inline comments.
- At most five inline comments, highest severity first, only on lines added on the RIGHT side of
  `review.diff`. Everything else (no valid anchor, no diff, overflow) goes into the summary. Duplicates
  collapse. Suggestions are shown in a plain text fence and are never native `suggestion` blocks.
- `review.diff` must be a unified diff with standard `a/` and `b/` prefixes.

**Optional description section.** The renderer requires an explicit flag. The server sets it on first repository discovery and preserves existing preferences. If the repository allows it and the trusted policy permits, publication moves the high-level summary to `Publication.description`. Only that section is appended or replaced. A dedicated installation secret subkey authenticates the exact old section for this repository and PR; duplicate markers, edits within the section, invalid signatures and oversized bodies block the write. The publisher compares two fresh reads under its PR lock. GitHub rejects `If-Match` on this endpoint, so this reduces but cannot eliminate a race with a concurrent edit. An uncertain update is reconciled by reading the PR again, never by repeating the PATCH. Turning the setting off does not remove a section previously posted.

**One publisher, two entry points.** `publishOnce` takes an independently confirmed private plan from the server. It bypasses only the automatic posting flags, requires a completed private result, compares the live rendering with the approved content and rechecks the live PR immediately before writing. It signals possible writes to the server so uncertain results are not blindly retried.

The worker uses **`publish`**. It refuses (before any request where possible) a preview review, a
repository without `enabled && publish`, a review that is not `completed`/`publishing` with a complete
result, a draft or fork PR, and a different repository. It then re-reads the live PR and rejects closed,
draft, archived, fork, retargeted or moved-head PRs. Then:

1. Anchors are validated against GitHub's own file patches for the current head, not the local diff.
2. All reads happen before any write: summary comments, bot reviews, bot review comments. Lists that
   cannot be read completely (page cap) abort the publish.
3. Only comments authored by Rook's own bot user (`<slug>[bot]`, type `Bot`) count. Markers are only
   recognized in the positions our templates put them, and all untrusted text has `<!--` defused.
4. Zero summaries: create. One: update if different, otherwise do nothing. More than one: throw
   `AmbiguousError` and write nothing.
5. One batched `COMMENT` review pinned to the reviewed `commit_id`, only when there are new findings. A
   finding already posted by an earlier run (fingerprint of path + normalized title + changed line text)
   is not repeated, and a run that already posted its review (per-run marker) is not posted twice.
6. A write is never retried. If the answer was lost (network error, 5xx), it re-reads GitHub: if the write
   landed it carries on; if not, it throws `WriteError`; if it cannot tell, `AmbiguousError`. A later
   `publish` always starts by reconciling.

Publishing for one PR is serialized in-process.

**`commands`** finds `/rook review` and `@<slug> review` (plus configured aliases). It reads comments since a
cursor with one repository-wide request, then returns only comments that are:

- authored by a human user (bots, including Rook, are ignored) created at or after `since` (edits of older comments do not trigger),
- a standalone command on its own line, outside quotes, code, indented blocks and HTML comments,
- from someone with `admin`, `maintain` or `write` on the repository (checked through the API, with
  `author_association` only used to skip lookups for obvious non-maintainers),
- on an open pull request of this repository.

The caller still deduplicates by comment id. Any API failure throws, so the caller does not advance its cursor.

## Untrusted Markdown

Model output, PR text and paths are escaped before they are posted: HTML is escaped, `@mentions` and `#123`
references are broken with a zero-width space, links, images and bare URLs are inert, bidi/zero-width/control
characters are removed, headings and lists cannot start from untrusted text, inline code and fences cannot be
escaped, comment markers cannot be forged, and bodies are capped below GitHub's limit.

## Rate limits and requests

Requests are sequential per client, paginated with a page cap that fails closed instead of truncating, and
reads use `If-None-Match` where useful (never for reconciliation). Remaining quota is tracked per bucket (app
vs. installation); below a reserve, or after a primary/secondary limit or `Retry-After`, requests throw
`RateLimitError` without touching the network until the window passes. Idempotent reads retry twice on a network
error or 5xx. Writes are never retried and are spaced one second apart.

## Tests

`pnpm exec vp test run packages/github` (172 tests, offline). `pnpm --filter @rook/github typecheck`.

- GitHub is an in-memory fake with synthetic data. The real Octokit adapter is tested against a loopback HTTP
  server with an RSA key generated per run. Nothing contacts github.com or uses real credentials.
- Snapshots are tested with mocked commands (argv, environment, redaction, cleanup, validation) and with the real
  `git` binary against a synthetic local origin (hooks, templates and ambient `GIT_*` variables must not run).

## Known gaps

- **Not run against real GitHub.** Endpoint behavior, response fields and the minimum App permissions come from
  documentation and the loopback tests, not from a disposable installation. Expect to need: Metadata read,
  Contents read, Pull requests read (preview) and write (publishing); confirm before documenting.
- Full-history fetch (no depth or filter, because the reviewer has no network). Large repositories are slow; the
  only bounds are a 5 minute git timeout and process output limits. There is no disk quota. Run one snapshot at a time.
- `PullRequest.baseSha` is GitHub's `base.sha`, which is not guaranteed to be the merge base; the reviewer must compute it.
- The bare repository handed to `run` is clean, but this package cannot make the reviewer's own git calls safe. They
  must use the same isolation (no hooks, global/system config, external filters or diff drivers).
- Fork PRs can be reviewed (preview) but `publish` refuses them: maintainer-approved publishing of a specific fork SHA
  needs an approval record in the contract. `commands` returns requests on fork PRs and leaves the decision to the server.
- Command aliases need `createGitHub({ aliases })`; the default exports only accept `/rook` and `@<slug>`.
- Final publication reconciles against GitHub. Progress delivery stores opaque remote IDs in the server’s private outbox. List endpoints are assumed
  read-after-write consistent; if not, a lost write can read as "did not land" (`WriteError`, no duplicate), and the next
  publish reconciles again.
- Finding identity is title-based; if the model rewords a title for the same issue, it can be posted again.
- Rate-limit state is in memory and resets on restart. Locks are in-process (single instance only).
- GitHub.com only (hosts are fixed), REST only. Webhooks only wake polling. No GraphQL or thread resolution.
- Tested on macOS with Apple Git 2.54 only; Linux amd64/arm64 and Windows are untested.

## Live progress

`reportProgress` shows a run's activity on one channel and returns a receipt; the server owns
durable state, retries, cleanup and the single periodic loop. It only shows phases and real counts
from `HostProgress` (never PR text, code, URLs, model reasoning or invented numbers).

Every call validates the input, requires `repo.enabled && repo.publish` and the channel preference
(`progressChecks` / `progressComment`, absent means on), refuses fork and draft runs, then takes the
same per-PR lock as final publication. Under the lock it re-reads the PR (open, same repository,
not a draft, not a fork, exact head SHA, base ref and base SHA), calls `delivery.canWrite()`
immediately before each mutation and `delivery.beforeCreate()` immediately before each POST.

- **Check** (`checks: write` needed): one check run named `Rook / Code review` per run, created on
  the exact head with `external_id` = run id and `started_at` = run creation. It is found again by
  head, app id, name and external id. `queued` maps to queued, other running phases to
  `in_progress`, terminal phases to `completed` with `success` (success), `neutral` (findings,
  incomplete, unconfirmed), `failure` (failure) or `cancelled` (cancelled, superseded). A fast run
  may create its check already completed. A completed check is never changed. A check is not
  created when a newer run already has one on the head. When the target is stale, only our own open
  check for that head is closed as `cancelled`; nothing new is created.
- **Comment**: the live state is a short banner inside the one bot-owned summary comment
  (`SUMMARY_MARKER`), above any previous completed content, which is kept. Final publication
  rewrites the whole comment and so removes the banner. A terminal update removes the run's banner
  and restores earlier content exactly (or leaves a one-line stop note when there was none). It never
  creates a comment, overrides a newer run's banner, re-adds a banner that publication removed or
  recreates a deleted comment.

Receipts: `sent` with the check run or comment id; `stale` when there is nothing to do or a newer
or final state wins (including disabled preferences, a refused `canWrite`/`beforeCreate`, a stale
target, or duplicate Rook comments); `retry` for rate limits, 5xx/network errors and creates that
may have landed but are not visible; `unsupported` when the app lacks `checks: write` or GitHub
answers 401/403. An uncertain write is reconciled by reading back, never repeated; with
`reconcileOnly` an absent object is `retry`, never a second POST. Unexpected responses and invalid
input throw.
