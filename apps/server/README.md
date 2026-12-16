# @rook/server

The Rook v0.1 backend: one Node 24 process that serves the web app and a same-origin JSON API, stores state in SQLite, runs one review at a time and (optionally) polls GitHub. It posts to GitHub only with automatic publication enabled or when you explicitly confirm one saved review.

## Run it locally

```sh
pnpm install --frozen-lockfile
pnpm build                 # builds apps/web/dist, which the server serves
pnpm start                 # = vpx ./apps/server/src/main.ts, listens on http://127.0.0.1:3000
```

On first start Rook:

1. creates the data directory (default `./.rook`, or `ROOK_DATA_DIR`) with mode `0700`;
2. generates a root secret at `<data>/rook.secret` (mode `0600`) unless you supplied one;
3. writes a one-time setup token to `<data>/setup-token` and logs the command to read it (never the token itself).

Open the app, paste the token (`cat .rook/setup-token`) and choose an admin username and password (12+ characters). The token file is deleted when setup succeeds. There is no public sign-up and no email.

For development use `pnpm dev` at the workspace root. The local Vite+ runner (`vpx --watch`) restarts Node for backend changes and excludes `apps/web/**`. In `dev` mode the Effect request handler and Vite share the same loopback listener (default `127.0.0.1:3000`); Vite handles frontend requests and HMR only. The worker and poller start once with the backend, not once per module reload. Production keeps the static SPA handler and never loads Vite. Dev mode refuses non-loopback hosts or trusted-proxy authentication; test those with `pnpm build && pnpm start`.

### Docker

The image uses `vp pack` at build time to emit JavaScript modules for Node 24. It runs `node apps/server/src/main.mjs` directly, not the source runner or a Vite server.

`compose.yaml` binds the container to `127.0.0.1:3000` and mounts `/data`. Read the setup token with:

```sh
docker compose exec rook cat /data/setup-token
```

## Configuration (deployment only, `ROOK_*` environment)

These can't be changed from the UI. A browser session can't change its own trust boundary.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ROOK_HOST` | `127.0.0.1` | Listen address. Keep it private. |
| `ROOK_PORT` | `3000` | Listen port. |
| `ROOK_DATA_DIR` | `<repo>/.rook` | SQLite files, root secret, setup token. |
| `ROOK_WEB_DIST` | `<repo>/apps/web/dist` | Static SPA directory. |
| `ROOK_SECRET` / `ROOK_SECRET_FILE` | generated file | 32 random bytes, Base64 (`openssl rand -base64 32`). Set one, never both. |
| `ROOK_ORIGINS` | – | Extra exact origins accepted for mutations, comma-separated (e.g. `https://rook.internal`). Needed when a proxy rewrites `Host`. |
| `ROOK_SECURE_COOKIES` | `false` | Set `true` when users reach Rook over HTTPS. |
| `ROOK_POLL_INTERVAL_SECONDS` | `30` (min 15) | Polling interval for enabled repositories (up to 20% jitter). Webhook deliveries only make a poll happen sooner. |
| `ROOK_AUTH_MODE` | `local` | `local` or `trusted-proxy`. |
| `ROOK_TRUSTED_PROXIES` | – | Proxy mode: proxy socket addresses/CIDRs. Wildcards and very broad ranges are rejected. |
| `ROOK_AUTH_USER_HEADER` | – | Proxy mode: identity header the proxy **overwrites** (e.g. `Remote-User`). |
| `ROOK_AUTH_ALLOWED_USERS` | – | Proxy mode: comma-separated allowlist of exact usernames. |

Invalid values stop startup with a message; nothing silently falls back. Ambient `BETTER_AUTH_*` / `AUTH_SECRET` variables are removed at startup and never configure Rook.

### Review limits

Operator review limits resolve per field: reviewer defaults < values saved in the UI (SQLite) < `ROOK_CONFIG_FILE` < individual `ROOK_REVIEW_*` variables. Values from the file or environment are read-only over HTTP (`PATCH /api/settings` returns 409) and are never copied into SQLite; removing them makes an earlier UI value apply again. Each review reads the effective limits when it starts, so an edit applies to the next run. Repository policy can only reduce them.

| Field | Variable | Range | Default ceiling |
| --- | --- | --- | --- |
| `wallSeconds` | `ROOK_REVIEW_WALL_SECONDS` | 10–3600 | 3600 |
| `maxRequests` | `ROOK_REVIEW_MAX_REQUESTS` | 1–240 | 240 |
| `maxToolCalls` | `ROOK_REVIEW_MAX_TOOL_CALLS` | 1–400 | 400 |
| `maxFindings` | `ROOK_REVIEW_MAX_FINDINGS` | 1–20 | 10 |
| `maxFiles` | `ROOK_REVIEW_MAX_FILES` | 1–500 | 400 |
| `maxTokens` | `ROOK_REVIEW_MAX_TOKENS` | 1000–4000000 | 4000000 |

For built-in values only, Rook starts at 600 seconds, 60 requests, 80 tool calls and 600,000 tokens and scales up with the size of the allowed change. Settings show the ceilings, not a predicted charge. [Scheduling and benchmarks](../../docs/large-reviews.md#adaptive-scheduling). Explicit operator limits are not automatically raised.

`ROOK_CONFIG_FILE` points to strict YAML with only a `review` mapping:

```yaml
review:
  wallSeconds: 300
  maxFindings: 5
```

Unknown keys, duplicate keys, tags, aliases, quoted numbers and out-of-range values stop startup. Nothing in the file is interpolated, and deployment settings (listen address, proxy trust, secrets) are not read from it.

### Model profiles (context window limits)

A provider saves one endpoint and one model, and its limits belong to that exact route. `POST /api/providers` accepts optional flat integer fields `contextWindowTokens`, `maxInputTokens` and `maxOutputTokens` (ranges and consistency come from `modelLimitsError` in `@rook/core`; a violation is a 400 with that message and nothing is saved). Providers returned by the API carry the set overrides plus `detectedLimits` when the endpoint reported any; unset fields are absent, never zero. Existing providers start with everything unset.

- **Saving.** On an edit of the same profile, an omitted field keeps its stored value, a number replaces it and `null` clears it (omitting all three keeps all three). The merged result must be valid, so a kept window can reject a new, larger input cap. Same profile means the same *normalized* endpoint (case-insensitive host, no trailing slash, no `/chat/completions` suffix) and the identical model id.
- **Changing the endpoint or the model** clears every stored override and every detected value. Only limits sent in that same request are kept. A key is still retained only for the same origin, as before.
- **Detected values** can only come from the server. A `detectedLimits` field in a request body is ignored.
- **Discovery** happens only on `POST /api/providers/:id/test`, never on save, list, review or poll. It makes one `GET <normalized base URL>/models` to the configured endpoint, with the provider key if one is saved, no redirects, no cookies, a 5 s limit and a 4 MiB body limit, then looks for exactly one entry whose `id` equals the model. It reads `context_length`, `max_input_tokens`, `max_output_tokens`, OpenRouter's `top_provider.context_length` / `top_provider.max_completion_tokens` and `per_request_limits.prompt_tokens` / `completion_tokens`. When several values describe one limit, the smallest wins. No other host (catalog, vendor site) is contacted, and nothing is inferred from names.
- **Edge cases.** A missing, failing, redirecting, slow, oversized, non-JSON or unsupported `/models` is silently "nothing detected": it adds no failed check and changes nothing. A model that is not listed, or listed more than once, detects nothing. A value outside the supported range (for example a real 4096-token window) causes that whole limit to be dropped rather than replaced by a larger sibling value; an input cap above the detected window is dropped. A response with no limits keeps earlier detections; a response with limits replaces the whole detected set. The answer is stored only if the provider's endpoint, model and key are still what was asked (checked atomically in SQLite); if it was edited meanwhile the answer is discarded and the check runs against the current profile. Clients are notified only when stored values change.
- **Reviews.** Every review and provider test passes the overrides and `detectedLimits` to the reviewer in `ModelConfig`; the reviewer resolves them with `resolveModelLimits` (overrides can lower but never exceed what the endpoint reported). The limits are read when the job starts.

### Trusted proxy mode (e.g. Authelia)

```yaml
environment:
  ROOK_AUTH_MODE: trusted-proxy
  ROOK_TRUSTED_PROXIES: "172.30.0.5/32"
  ROOK_AUTH_USER_HEADER: Remote-User
  ROOK_AUTH_ALLOWED_USERS: operator
```

All three inputs are required. Rook checks the **immediate socket peer** (not `X-Forwarded-For`) against `ROOK_TRUSTED_PROXIES` on every request: UI, API and the event stream. It rejects direct, missing, duplicated or non-allowlisted identities and never falls back to local login. Configure the proxy to strip any client-supplied identity header and set its own. Keep the app port reachable only from the proxy. Changes apply after the container is recreated.

The one exception is `POST /api/github/webhook`. GitHub is never the proxy user, so this route is matched before any identity, session or same-origin check and is authenticated only by its HMAC signature (`X-Hub-Signature-256`, constant-time, over the raw body, 1 MiB limit). Configure the proxy to pass that exact path and method without authentication. It accepts deliveries from the proxy or directly. Every other path, including `GET /api/github/webhook` and anything below it, keeps the normal checks.

## Secrets, backups and recovery

- One root secret is expanded with HKDF-SHA-256 into separate keys: `rook/auth/v1` (passed only to Better Auth), `rook/credentials/v1` (AES-256-GCM for provider API keys and the GitHub App private key, random 96-bit nonce, record identity as associated data) and an instance-marker key.
- At startup the key is checked against an authenticated marker in the database before anything is served. A missing, malformed or different key stops startup with guidance. **An initialized instance never gets a newly generated key.**
- Back up `rook.secret` **separately** from the database. The default file protects against a database-only leak, not against a copy of the whole data volume.
- To restore: put the database files and the matching `rook.secret` back in the data directory, or mount the secret and set `ROOK_SECRET_FILE`.
- Changing the root secret means migrating every stored credential and all sessions. Re-entering the provider keys and GitHub App key and signing in again is the supported path today.

Saved credentials are never sent back to the browser, logged, or included in events. Error text from GitHub or the provider is bounded and has known secrets redacted before storage.

### Reset the admin password

Stop the server, then:

```sh
pnpm --filter @rook/server reset-password <username>   # prompts without echo
# or non-interactively: printf '%s\n' "$NEW_PASSWORD" | pnpm --filter @rook/server reset-password <username>
```

This revokes every existing session for that user.

## Data files

| File | Owner | Contents |
| --- | --- | --- |
| `rook.sqlite` (+ `-wal`, `-shm`) | Drizzle migrations in `drizzle/` | Instance marker, UI-saved review limits and repository defaults, providers, GitHub App, sealed webhook secret, repositories, reviews, event log, processed commands. |
| `auth.sqlite` | SQL in `auth-migrations/` | Better Auth users, accounts, sessions. Kept separate so each table has one migration owner. |
| `rook.secret` | Rook | Root secret (if not supplied externally). |
| `setup-token` | Rook | One-time bootstrap token; removed after setup. |

All of them are created with mode `0600`. Migrations are reviewed SQL applied at startup; schema push is never used. To change the schema, edit `src/db/schema.ts`, run `pnpm --filter @rook/server db:generate`, then review the generated SQL. For Better Auth changes, run `pnpm exec vpx ./apps/server/scripts/generate-auth-sql.ts` and commit its output as a new numbered file.

## Behavior summary

- **API.** `CONTRACT.md` is the source of truth. Every response is JSON; errors are `{ "error": string }` with a non-2xx status. Mutations require `Content-Type: application/json` and a same-origin `Origin` (or `Sec-Fetch-Site: same-origin`), and the session cookie is `HttpOnly`/`SameSite=Strict`. Failed logins are throttled per peer address. Better Auth's own HTTP routes are not mounted.
- **Private reviews.** `POST /api/reviews` re-reads the open PR, requires the selected head SHA to match, queues a private review and **never** publishes. Retry starts another private review of the pinned revision.
- **Continuation.** Completed portions of an incomplete review can be resumed with a confirmed private pass. The server stores its progress, internal cursor and result together, and prevents duplicate active children with a unique index. A pass has fresh limits. Changing revisions, filters or the provider can require starting over. Only an explicit `maxTotalTokens` on a new private run or a continuation authorizes additional passes. A fresh grant starts at zero and cannot inherit an earlier grant. A budgeted job interrupted in flight is never replayed; queued work retains its remaining allowance.
- **Repository path filters.** Operator filters persist across repository syncs, use CodeRabbit path-filter syntax and only narrow access. They are separate from the automatic review and posting flags.
- **Code hosts.** One active connection, backed by an explicit registry of trusted adapters. GitHub.com is the only production registration. The legacy `github_app` table and credential encryption context remain readable. See [code hosts](../../docs/code-hosts.md).
- **Progress.** A separate Effect loop reads `host_progress` and the durable review and activity records. Automatic posted reviews may show status before final publication. Check runs require optional Checks: write. Permission refusal does not block review work. Both channels are independently configurable. No previously completed jobs are backfilled during upgrades.
- **Worker.** Durable SQLite queue with an atomic claim (`UPDATE … RETURNING`), a 30-minute wall-time bound and cancellation. The single process owns all active jobs; no lease renewal timer is needed. In production, interrupted unbudgeted reviews are requeued (at most 3 attempts). Watch mode (`pnpm dev`) marks interrupted reviews failed instead of spending more on each reload. Queued work survives. An interrupted publication is marked for inspection and **not** retried.
- **Webhook wake-ups.** `POST /api/github/webhook` is a raw route outside the typed API and the access middleware. A delivery must carry `X-Hub-Signature-256`, `X-GitHub-Event` and `X-GitHub-Delivery`. Missing or wrong signatures get 401, missing event or delivery headers 400, bodies over 1 MiB 413, all without a body. The secret is 32 random bytes from Rook (or the one GitHub generated for a manifest App), sealed with `rook/credentials/v1` and the connection identity as associated data, stored in `meta` and dropped when another App is connected. It is never returned, logged or sent to the browser. Accepted deliveries are acknowledged with 202. A bounded in-memory set (1,024 IDs) ignores replays. `pull_request` (opened, synchronize, reopened, ready_for_review, closed, labeled, unlabeled, edited with a base change) and `issue_comment` (created on a pull request) wake one poll of that repository if it is known and automatic. `installation` and `installation_repositories` start a sync. `ping` only records the delivery time. Bursts coalesce: one poll per repository at a time, plus one more if something arrived meanwhile. The scheduled poll skips a repository a wake-up is already polling. Payload contents never decide anything.
- **App manifest registration.** `POST /api/github/registration {posting}` returns GitHub's form URL with a one-time `state` and the manifest. The state is random, bound to the signed-in user, kept in memory for one hour and consumed on first use. GitHub returns to `/repositories?code&state`. The browser sends both to `POST /api/github/registration/complete`, which checks the state before calling `POST /app-manifests/{code}/conversions` without credentials, then stores the App exactly like a manual connection. The webhook is included only when Rook was opened at a public HTTPS address. The CSP allows `form-action https://github.com` for this one POST.
- **Repository defaults.** `GET` and `PUT /api/repository-defaults` store `{mode, summary}` in `meta`. They apply only when a sync inserts a repository for the first time. An automatic default sets `automaticSince` and `commandsSince` to the discovery time, like turning Automatic on by hand.
- **Check permission.** When GitHub refuses the status check for lack of permission, Rook records the connection identity in `meta` and reports `host.checksDenied` in status. A later successful check delivery or new credentials clear it.
- **Polling.** Only for repositories with `enabled: true`, using the selected default provider (otherwise the earliest saved provider). New activations follow PRs created after activation. Draft and fork PRs are skipped (manual only). [Target and label rules](../../README.md#who-can-start-a-review) run before jobs or progress deliveries are created. Each automatic run is deduplicated by `installation:repository:PR:target-branch:head` across restarts. A newer head supersedes queued automatic work and aborts in-flight investigation and verification on the older head. It cannot retract writes already sent. Maintainer commands come from `@rook/github` `commands()` and are deduplicated by comment id. Failures back off per repository.
- **New pushes.** On a new head the worker looks for a completed automatic review of this PR, matching installation, target branch and SHA, provider id, model and posting mode. For public runs only a successfully published run qualifies. Git must confirm ancestry locally. The worker can reuse unchanged JS/TS files outside the affected dependency graph. A private, versioned cache of digests and links is stored with the result, never sent to browsers. See [large reviews](../../docs/large-reviews.md). Manual runs never seed this comparison.
- **Automatic publication guard.** A worker publishes only if it was automatic or command-triggered, the repository has `enabled` and `publish` on **at completion time**, the result is complete, it wasn't cancelled or superseded, and `@rook/github` `publish()` revalidates the PR. A failed publish is recorded as ambiguous and never retried automatically.
- **One-time publication.** The GitHub preview uses the saved review or a validated parent chain. A separate authenticated `POST /api/reviews/:id/publish` accepts only its confirmation digest. The server recomputes that plan, claims the record once in SQLite, and uses `publishOnce` without touching the repository flags. Live GitHub eligibility, patch alignment, duplicate suppression, restart and ambiguous-write safeguards still apply. The model never gets a publication tool.
- **PR status and photos.** Saved reviews can request current PR status without changing their pinned revision. These reads use the installation's permissions, including for manual reviews with automatic polling off. The authenticated avatar route sends only a numeric author ID to `avatars.githubusercontent.com`, never cookies or tokens. The server follows no redirects and checks content type, file signature, a 96 KiB cap and a four-second deadline. Up to 128 images are cached in memory for an hour. The browser caches them privately for one hour and can revalidate in the background. A missing image is not a review failure.
- **Live updates.** `GET /api/events?after=<cursor>` (or `Last-Event-ID`) replays the durable event log, then follows new commits without a gap. It coalesces bursts per review, sends keepalive comments every 15 s and `{type:'reset'}` for unknown cursors. The session is rechecked every 30 s and the stream ends when it expires or is revoked. Closing a tab never cancels a review.
- **Static app.** Serves `apps/web/dist` with a strict CSP and SPA fallback. Unknown asset paths return 404, and traversal is blocked.

## Tests

```sh
pnpm exec vp test run apps/server
pnpm --filter @rook/server typecheck
```

All tests are synthetic and offline. They cover config/CIDR validation, secrets and the vault (tampering, wrong key, restart, restore), store migrations, rollback and dedup, local auth bootstrap and sessions, CSRF, proxy mode (spoofed headers, direct access), review limit precedence, persistence and enforcement, providers, model profile persistence and discovery (stub `/models`, stale and failing answers, restart), repositories, previews, cancel/failure, polling dedup and supersession, the publication guard, restart recovery, SSE replay/resume/reset/revocation, and static serving. `src/e2e.test.ts` runs a real preview with `@rook/reviewer` against the scripted local endpoint and synthetic Git fixtures from `evals/`; GitHub is a local double.

## Known gaps (v0.1)

- UI-stored settings and `ROOK_CONFIG_FILE` cover review limits only. Deployment settings remain environment-only. A saved UI value can be changed but not reset to its default source.
- Polling has no conditional requests (ETags) or rate-limit-aware backoff of its own; it relies on `@rook/github` and per-repo exponential backoff.
- Event-log retention isn't pruned yet; the reset path exists for clients whose cursor is out of range.
