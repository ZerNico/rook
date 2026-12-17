# @rook/server

One Node 24 process serves the web app and same-origin JSON API, stores state in SQLite, polls GitHub and runs one review at a time. The server decides when a write is authorized. The code host publisher performs it.

- [Local development and checks](../../docs/contributing/development.md)
- [Installation, password reset and recovery](../../docs/installation.md)
- [Environment variables, authentication and limit precedence](../../docs/configuration.md)
- [Credential storage and trust boundaries](../../docs/security.md)
- [API contract](../../CONTRACT.md)

`pnpm start` runs `vpx ./apps/server/src/main.ts` from the workspace root. In development the worker and poller start with the backend, not on frontend reloads. The production image runs `node apps/server/src/main.mjs` directly from the `vp pack` output.

## Model profiles

A provider saves one endpoint and one model, and its limits belong to that exact route. `POST /api/providers` accepts optional flat integer fields `contextWindowTokens`, `maxInputTokens` and `maxOutputTokens` (ranges and consistency come from `modelLimitsError` in `@rook/core`). Invalid limits return 400 with the validation message. Nothing is saved. Providers returned by the API carry the set overrides plus `detectedLimits` when the endpoint reported any. Unset fields are absent, never zero. Existing providers start with everything unset.

- **Saving.** On an edit of the same profile, an omitted field keeps its stored value, a number replaces it and `null` clears it (omitting all three keeps all three). The merged result must be valid, so a kept window can reject a new, larger input cap. Same profile means the same *normalized* endpoint (case-insensitive host, no trailing slash, no `/chat/completions` suffix) and the identical model id.
- **Changing the endpoint or the model** clears every stored override and every detected value. Only limits sent in that same request are kept. Rook keeps a saved key only for the same origin.
- **Detected values** can only come from the server. A `detectedLimits` field in a request body is ignored.
- **Discovery** happens only on `POST /api/providers/:id/test`, never on save, list, review or poll. It makes one `GET <normalized base URL>/models` to the configured endpoint, with the provider key if one is saved, no redirects, no cookies, a 5 s limit and a 4 MiB body limit, then looks for exactly one entry whose `id` equals the model. It reads `context_length`, `max_input_tokens`, `max_output_tokens`, OpenRouter's `top_provider.context_length` / `top_provider.max_completion_tokens` and `per_request_limits.prompt_tokens` / `completion_tokens`. When several values describe one limit, the smallest wins. No other host (catalog, vendor site) is contacted, and nothing is inferred from names.
- **Edge cases.** A missing, failing, redirecting, slow, oversized, non-JSON or unsupported `/models` is silently "nothing detected": it adds no failed check and changes nothing. A model that is not listed, or listed more than once, detects nothing. A value outside the supported range (for example a real 4096-token window) causes that whole limit to be dropped rather than replaced by a larger sibling value. An input cap above the detected window is dropped. A response with no limits keeps earlier detections. A response with limits replaces the whole detected set. The answer is stored only if the provider's endpoint, model and key are still what was asked (checked atomically in SQLite). If it was edited meanwhile the answer is discarded and the check runs against the current profile. Clients are notified only when stored values change.
- **Reviews.** Every review and provider test passes the overrides and `detectedLimits` to the reviewer in `ModelConfig`. The reviewer resolves them with `resolveModelLimits` (overrides can lower but never exceed what the endpoint reported). The limits are read when the job starts.

## Deployment settings

[`config.ts`](src/config.ts) validates deployment settings at startup. [`settings.ts`](src/settings.ts) resolves review limits per field. `GET /api/settings` returns effective values and their sources. `PATCH /api/settings` rejects changes to externally managed fields with 409. A `null` patch clears a stored override.

[`secret.ts`](src/secret.ts) derives purpose-specific keys using `rook/auth/v1`, `rook/credentials/v1`, `rook/instance-marker/v1` and `rook/pr-description/v1`. The startup marker check binds each initialized database to its root secret.

## Data files

| File | Owner | Contents |
| --- | --- | --- |
| `rook.sqlite` (+ `-wal`, `-shm`) | Drizzle migrations in `drizzle/` | Instance marker, UI-saved review limits and repository defaults, providers, GitHub App, sealed webhook secret, repositories, reviews, event log, processed commands. |
| `auth.sqlite` | SQL in `auth-migrations/` | Better Auth users, accounts, sessions. Kept separate so each table has one migration owner. |
| `rook.secret` | Rook | Root secret (if not supplied externally). |
| `setup-token` | Rook | One-time bootstrap token. Removed after setup. |

All of them are created with mode `0600`. Migrations are reviewed SQL applied at startup. Schema push is never used. To change the schema, edit `src/db/schema.ts`, run `pnpm --filter @rook/server db:generate`, then review the generated SQL. For Better Auth changes, run `pnpm exec vpx ./apps/server/scripts/generate-auth-sql.ts` and commit its output as a new numbered file.

## Request handling and jobs

- **API.** For typed JSON routes, errors are `{ "error": string }` with a non-2xx status. Mutations require `Content-Type: application/json` and a same-origin `Origin` (or `Sec-Fetch-Site: same-origin`), and the session cookie is `HttpOnly`/`SameSite=Strict`. Failed logins are throttled per peer address. Better Auth's own HTTP routes are not mounted.
- **Private reviews.** `POST /api/reviews` re-reads the open PR, requires the selected head SHA to match, queues a private review and **never** publishes. Retry starts another private review of the pinned revision.
- **Continuation.** Completed portions of an incomplete review can be resumed with a confirmed private pass. The server stores its progress, internal cursor and result together, and prevents duplicate active children with a unique index. A pass has fresh limits. Changing revisions, filters or the provider can require starting over. Each pass is queued only by an explicit continue.
- **Repository path filters.** Operator filters persist across repository syncs, use CodeRabbit path-filter syntax and only narrow access. They are separate from the automatic review and posting flags.
- **Code hosts.** One active connection, backed by an explicit registry of trusted adapters. GitHub.com is the only production registration. The legacy `github_app` table and credential encryption context remain readable. See [code hosts](../../docs/contributing/code-hosts.md).
- **Progress.** A separate Effect loop reads `host_progress` and the durable review and activity records. Automatic posted reviews may show status before final publication. Check runs require optional Checks: write. Permission refusal does not block review work. Both channels are independently configurable. No previously completed jobs are backfilled during upgrades.
- **Worker.** Durable SQLite queue with an atomic claim (`UPDATE … RETURNING`), a 75-minute worker timeout and cancellation. The single process owns all active jobs. No lease renewal timer is needed. In production, interrupted reviews are requeued (at most 3 attempts). Watch mode (`pnpm dev`) marks interrupted reviews failed instead of spending more on each reload. Queued work survives. An interrupted publication is marked for inspection and **not** retried.
- **Webhook wake-ups.** `POST /api/github/webhook` is a raw route outside the typed API and the access middleware. A delivery must carry `X-Hub-Signature-256`, `X-GitHub-Event` and `X-GitHub-Delivery`. Missing or wrong signatures get 401, missing event or delivery headers 400, bodies over 1 MiB 413, all without a body. The secret is 32 random bytes from Rook (or the one GitHub generated for a manifest App), sealed with `rook/credentials/v1` and the connection identity as associated data, stored in `meta` and dropped when another App is connected. It is never returned, logged or sent to the browser. Accepted deliveries are acknowledged with 202. A bounded in-memory set (1,024 IDs) ignores replays. `pull_request` (opened, synchronize, reopened, ready_for_review, closed, labeled, unlabeled, edited with a base change) and `issue_comment` (created on a pull request) wake one poll of that repository if it is known and automatic. `installation` and `installation_repositories` start a sync. `ping` only records the delivery time. Bursts coalesce: one poll per repository at a time, plus one more if something arrived meanwhile. The scheduled poll skips a repository a wake-up is already polling. The payload never determines review eligibility or write permission.
- **App manifest registration.** `POST /api/github/registration` with `posting` and optional `owner` and `returnTo` returns GitHub's form URL with a one-time `state` and the manifest. The state is random, bound to the signed-in user, kept in memory for one hour and consumed on first use. GitHub redirects to `/welcome` or `/repositories` with `code` and `state`. The browser sends both to `POST /api/github/registration/complete`, which checks the state before calling `POST /app-manifests/{code}/conversions` without credentials, then stores the App exactly like a manual connection. The webhook is included only when Rook was opened at a public HTTPS address. The CSP allows `form-action https://github.com` for this one POST.
- **Repository defaults.** `GET` and `PUT /api/repository-defaults` store `{mode, summary}` in `meta`. They apply only when a sync inserts a repository for the first time. An automatic default sets `automaticSince` and `commandsSince` to the discovery time, like turning Automatic on by hand.
- **Check permission.** When GitHub refuses the status check for lack of permission, Rook records the connection identity in `meta` and reports `host.checksDenied` in status. A later successful check delivery or new credentials clear it.
- **Polling.** Only enabled repositories are polled for reviews. Rook uses the default provider or the earliest saved provider. [Eligibility rules](../../docs/automation.md) run before creating a job or progress delivery. Automatic runs are deduplicated by `installation:repository:PR:target-branch:head` across restarts. Maintainer commands come from `@rook/github` `commands()` and are deduplicated by comment ID. Failures back off per repository.
- **New pushes.** On a new head the worker looks for a completed automatic review of this PR, matching installation, target branch and SHA, provider id, model and posting mode. For public runs only a successfully published run qualifies. Git must confirm ancestry locally. The worker can reuse unchanged JS/TS files outside the affected dependency graph. A private, versioned cache of digests and links is stored with the result, never sent to browsers. See [large reviews](../../docs/large-reviews.md). Manual runs never seed this comparison.
- **Automatic publication guard.** [`app.ts`](src/app.ts) rechecks repository flags, connection, installation and newer work at completion. Automatic and command runs need posting permission and a complete result or a [fully accounted gap](../../docs/large-reviews.md#posting-with-a-gap). The publisher revalidates the live PR. An eligible completed continuation series uses the one-time publisher and can replace a partial post. An uncertain write is never retried automatically.
- **One-time publication.** The GitHub preview uses the saved review or a validated parent chain. A separate authenticated `POST /api/reviews/:id/publish` accepts only its confirmation digest. The server recomputes that plan, claims the record once in SQLite, and uses `publishOnce` without touching the repository flags. Live GitHub eligibility, patch alignment, duplicate suppression, restart and ambiguous-write safeguards still apply. The model never gets a publication tool.
- **PR status and photos.** Saved reviews can request current PR status without changing their pinned revision. These reads use the installation's permissions, including for manual reviews with automatic polling off. The authenticated avatar route sends only a numeric author ID to `avatars.githubusercontent.com`, never cookies or tokens. The server follows no redirects and checks content type, file signature, a 96 KiB cap and a four-second deadline. Up to 128 images are cached in memory for an hour. The browser caches them privately for one hour and can revalidate in the background. A missing image is not a review failure.
- **Live updates.** `GET /api/events?after=<cursor>` (or `Last-Event-ID`) replays the durable event log, then follows new commits without a gap. It coalesces bursts per review, sends keepalive comments every 15 s and `{type:'reset'}` for unknown cursors. The session is rechecked every 30 s and the stream ends when it expires or is revoked. Closing a tab never cancels a review.
- **Static app.** Serves `apps/web/dist` with a strict CSP and SPA fallback. Unknown asset paths return 404, and traversal is blocked.

## Tests

```sh
pnpm exec vp test run apps/server
pnpm --filter @rook/server typecheck
```

All tests are synthetic and offline. They cover config/CIDR validation, secrets and the vault (tampering, wrong key, restart, restore), store migrations, rollback and dedup, local auth bootstrap and sessions, CSRF, proxy mode (spoofed headers, direct access), review limit precedence, persistence and enforcement, providers, model profile persistence and discovery (stub `/models`, stale and failing answers, restart), repositories, previews, cancel/failure, polling dedup and supersession, the publication guard, restart recovery, SSE replay/resume/reset/revocation, and static serving. `src/e2e.test.ts` runs a real preview with `@rook/reviewer` against the scripted local endpoint and synthetic Git fixtures from `evals/`. GitHub is a local double.

## Known gaps

- The poller relies on `@rook/github` and per-repository exponential backoff.
- Event-log retention isn't pruned yet. The reset path exists for clients whose cursor is out of range.
