# Rook — development plan

**Status:** Proposed · 2026-12-13 · Greenfield, no implementation yet

Rook is an open-source, self-hosted GitHub reviewer. Install one container, connect your own GitHub App and model endpoint, and preview what Rook would say on a pull request. Turn on posting per repository when you trust the results.

## What the first release must get right

- **Useful, quiet reviews.** Find regressions introduced by the change, cite the affected line and explain a concrete failure. A clean review with zero findings is a good result. An incomplete review is not a clean review.
- **A native GitHub experience.** One updatable summary with a collapsible walkthrough, one batched comment-only review when there are new inline findings, no repeated comments on every push. Never approve, block a merge or push code in v0.1.
- **Private by default.** No required public endpoint, hosted Rook account, telemetry, public dashboard links or inbound runner. GitHub still sees outbound requests. The configured model provider receives selected code; self-hosting Rook is not the same as running a local model. Preview means no GitHub writes, not no inference.
- **A real web app, not a required control plane.** Set up and operate Rook in a browser without editing YAML. Run the same review from the CLI without starting a server. No email, team setup or license service.
- **Works with existing repos.** No Rook file required. Respect scoped instructions and a documented subset of CodeRabbit configuration. Make the effective policy inspectable.

Scope v0.1 to one operator, one server process, one GitHub.com App, selected repositories, an OpenAI-compatible Chat Completions endpoint and one model per run. Start with one active review at a time. Support multiple configured endpoints without sending code to a different one behind the operator's back.

## Technical decisions

| Area | Proposed choice | Reason / constraint |
| --- | --- | --- |
| Toolchain | Node.js 24 LTS, strict TypeScript, ESM, pnpm 11 workspace | Available locally. One runtime for CLI, worker and HTTP. No task orchestrator initially. |
| Server | Effect v4, Effect Schema, Effect HTTP API, `@effect/platform-node` | Resource cleanup, cancellation, bounded concurrency and typed failures around I/O. Pure functions for policy, matching, diff logic and rendering. |
| AI | Our own reviewer using Effect AI and `@effect/ai-openai-compat` | Own the tools, evidence rules, budgets and context. Keep SDK details in an adapter. No general-purpose coding agent or second SDK by default. |
| GitHub | Octokit, GitHub App, installation tokens, REST first | Real bot identity; narrow per-installation access. Add GraphQL only for a demonstrated gap. |
| Repository | System Git, bare objects, no checkout; bounded literal search with `git grep` initially | One immutable view of tracked files. No running the project's tools. No embeddings or persistent symbol index. |
| Storage | SQLite WAL on a local volume, `drizzle-orm/effect-sqlite-node` over `@effect/sql-sqlite-node`, Drizzle Kit | Typed schema, queries and reviewed SQL migrations. Keep raw SQL for cases such as atomic job claims. Single-instance only. |
| Authentication | Better Auth for local sessions, optional trusted proxy mode | Single operator, one-time bootstrap, no public registration. Keep web login separate from GitHub App credentials and PR command authorization. |
| Configuration | `yaml`, Effect Schema, `minimatch` with adapter-specific rules | Normalize once, retain provenance. No executable config or remote includes. |
| Web | React + Vite, TanStack Router (file-based, typed search params) + Query, Tailwind v4, shadcn/ui with Vercel UI SDK (`--base ui-sdk`), Lucide | Static SPA served by the same process. Use `@ui-sdk/react` + `@ui-sdk/core` for UI behavior throughout. All AI features, including any future chat, use Effect AI. No Vercel AI SDK. |
| Live state | Typed JSON snapshots + one authenticated server-sent events (SSE) stream per browser tab | One app-wide connection across route changes. Mutations over HTTP. No per-review connections or token-by-token database writes. |
| Quality | Oxlint with `@cloudflare/oxlint-config` and `tsrs`, Oxfmt, separate TypeScript check | Apply to Rook development and CI only. Set root `options.typeAware: true` and `options.typeCheck: false` explicitly; `tsrs` supplies type information, the separate workspace typecheck owns compiler diagnostics. Verify a floating Promise fails lint. Validate React Hooks coverage separately. |
| Testing | Vitest 5, `@effect/vitest`, Playwright, synthetic Git histories and recorded provider fixtures | CI must work offline without model credentials, GitHub writes or paid calls. Live evaluations are opt-in. |
| Distribution | One non-root Docker image, Compose, persistent `/data`, loopback host binding by default | No required Redis, Postgres, public DNS or relay. Test on Linux amd64 and arm64 before advertising support. |

**Version baseline:** npm lists `effect`, `@effect/platform-node`, `@effect/ai-openai-compat`, `@effect/sql-sqlite-node` and `@effect/vitest` at 4.2.1. Pin these together, commit the lockfile and test upgrades together. This is a package metadata check, not an integration test. Start by compiling and exercising the AI adapter. The provider must support actual tool round-trips and validated results, not just list a model.

**Database and auth compatibility:** pin both `drizzle-orm` and `drizzle-kit` to `1.0.0-rc.6` for the first integration test. The published package includes an Effect-native SQLite Node driver and migrator. Generate versioned SQL at development time, review it and apply it at startup; never use schema push against user data. Check rollback, atomic job claim, migration from the prior schema and SQLite `bigint` values at JSON/SSE boundaries. Better Auth's general Drizzle adapter awaits queries; its version range alone does not demonstrate support for Effect queries. Prefer Better Auth's documented `node:sqlite` connection with separate auth tables and one migration owner per table, rather than wrapping each query. Test on a shared WAL database with distinct connections, including concurrent writes. If locking or migration ownership is problematic, isolate auth in a second SQLite file in the same data volume.

**What we own:** review policy, evidence, repository access, verification, publishing and review history. Effect AI supplies the model/tool plumbing. If an endpoint fails the capability test, isolate whether the limitation is in the endpoint or adapter before changing libraries. Do not build a plugin framework in anticipation of a second engine.

## Project shape

Use a small workspace. Create each part only when the corresponding milestone needs it.

```text
apps/cli/             local review, config explain, provider test
apps/server/          HTTP, auth, GitHub, SQLite, scheduler and publisher
apps/web/             setup, reviews, repositories, providers and settings
packages/core/        schemas, policy, diff anchors, findings, events, render plan
packages/reviewer/    orchestration, snapshot tools, model adapter, verification
evals/                cases, expected outcomes, replay and scoring
docs/                 setup, supported configuration and operational notes
```

`core` must be safe to import from a browser. `reviewer` is server-side and has no GitHub write capability. Both CLI and server call the same review operation. Neither SQLite nor a running GitHub App is required for a local review. Keep GitHub, persistence and HTTP as modules inside `server` until another consumer actually needs them.

### The contract to design first

- **Review input:** immutable repository identity and revisions, effective policy and source locations, allowed snapshot reader, prior finding references and run budget. No credentials in agent-visible data.
- **Review result:** revision IDs, summary, walkthrough, coverage and skipped reasons, candidate dispositions, publishable findings, usage and completion status. Each finding cites a changed-line anchor and supporting evidence, a trigger, observed consequence and severity. Optional fix text is not an edit operation.
- **Review events:** stable run ID and increasing sequence number, phase changes, bounded tool activity metadata, verification outcome, usage, completion or failure. No tokens, raw prompts, raw model reasoning or source dumps in logs. The web timeline can replay after a disconnect.
- **Publication plan:** derive the exact summary Markdown and inline review payload from the validated result. CLI output and the browser preview use this same plan. Only the publisher can apply it, after checking permissions, policy and current PR state again. Preview runs never enqueue writes.

## Review mechanics

1. **Pin the input.** Resolve trusted target branch tip, PR head and their merge base separately. Review the merge-base-to-head diff, not unrelated changes on the target branch. Load policy from the trusted target tip. For GitHub, use the base repository's PR ref and confirm its SHA. Never take a fetch URL from PR text. No checkout, submodules, hooks, external diff drivers, text conversion or repository-selected plugins.
2. **Filter before inference.** Build a numbered inventory of changed hunks. Apply path rules, secret-file exclusions and size limits before code reaches prompts, tools or logs. Apply the same restrictions to base reads, searches, both names of a rename and tool results. Ignore non-regular entries. Report skipped or truncated coverage; never claim an oversized PR was fully reviewed.
3. **Investigate.** Give one reviewer a small set of bounded tools: `readFile(path, revision, range)`, `searchCode(literal, glob)`, `findFiles(glob)` and `getDiff(path)`. `revision` is an enum, not a model-provided Git ref. Execute fixed commands with argument arrays and isolated Git configuration. No shell, arbitrary network, environment access, write tools or package installation. Treat PR text, code and comments as data, not instructions.
4. **Validate and challenge.** Require a typed result. Reject nonexistent paths, invalid anchors and unsupported claims. Run a fresh verification context for shortlisted candidates, with the claim and access to evidence but no investigator conversation. Look for an existing guard, an unchanged bug or an intentional behavior. Keep only supported findings. Measure the extra cost and false negatives against an investigator-only baseline.
5. **Render.** Group related findings, compare with earlier comments and cap output. Start with at most five inline comments and only anchor to added lines on the right side of the current GitHub diff. Use the summary for supported findings without a reliable inline anchor. Don't manufacture findings to fill a quota. Use one structured response for summary and findings initially, not a third agent.
6. **Fail visibly.** Bound wall time, model requests, total tool calls, output bytes and token usage across the entire run, including verification and retries. Enforce request/time limits even when usage is unavailable, show unknown usage as unknown and reject providers that cannot meet a required hard budget. A timeout, malformed result or missing diff is not a pass. No automatic posting on failed or incomplete runs.

**First quality test:** a change makes a lookup return `null` on a miss. An unchanged caller dereferences the result. Rook should cite the changed return line, identify the caller and explain the failure. In a paired case with an existing caller guard it should say nothing. A diff-only reviewer cannot reliably distinguish these cases.

## Policy and user experience

**Operator settings:** resolve instance settings by field: built-ins < SQLite UI settings < mounted instance YAML < `ROOK_*` environment. Replace lists as units. Externally set fields are read-only in the UI and API; show their source without copying values into SQLite. Decode through one Effect Schema model at startup. Invalid external values must not silently fall back. Keep credential references separate from policy. Protect stored secrets with a key outside the database, support `*_FILE` for mounted secrets and reject supplying both a secret and its file. Never send saved credentials back to the browser or expand environment variables in repository files.

**One instance secret, separate keys:** Rook owns the configuration surface. No Better Auth environment variables are required or exposed as configuration. Use `ROOK_SECRET_FILE` (preferred for managed deployments) or `ROOK_SECRET`, never both, representing 32 cryptographically random bytes encoded as Base64. On a fresh unmanaged install, atomically create `/data/rook.secret` with owner-only permissions and reuse it across restarts. Never auto-generate a replacement for an initialized instance. Validate the key against an authenticated instance marker before serving requests or starting workers. Missing, invalid or mismatched keys stop startup with recovery guidance, never a secret value.

- Use Node `crypto` HKDF-SHA-256 with distinct, stable purpose labels (e.g. `rook/auth/v1` and `rook/credentials/v1`). Pass only the encoded auth subkey to Better Auth through explicit server options. Ensure ambient library environment defaults cannot override Rook's auth keys or URL; test with conflicting environment values. Keep the one-time setup token and admin password independent from the root secret.
- Encrypt UI-stored provider keys and GitHub App private keys using the credential subkey and AES-256-GCM, with a fresh random 96-bit nonce per encryption and authenticated record identity. Store the format/key version, nonce, ciphertext and tag. Do not copy externally mounted credentials into SQLite. Never surface secret material in diagnostics, events, UI or logs.
- Back up the key separately from the database. The default local file protects a database-only leak, not a copy of the complete data volume. Test backup/restore, key mismatch, tampered ciphertext and restart. A root change requires a deliberate migration of both application credentials and any auth data encrypted under the old key, not simply changing an environment variable.

**Deployment-only settings:** listen address, data directory and proxy trust (auth mode, trusted peers, identity headers, operator allowlist) come from env or mounted instance config only. Default to local auth. A UI session cannot change its own trust boundary. Example with illustrative private proxy IP; list variables are comma-separated:

```yaml
environment:
  ROOK_AUTH_MODE: trusted-proxy
  ROOK_TRUSTED_PROXIES: "172.30.0.5/32"
  ROOK_AUTH_USER_HEADER: Remote-User
  ROOK_AUTH_ALLOWED_USERS: operator
```

Require all proxy trust inputs when enabled, reject wildcard trust, validate the immediate socket peer rather than a forwarded IP, and require the proxy to strip and overwrite identity headers. Reject direct, missing, ambiguous or unauthorized identities on UI, API and SSE, without falling back to local auth. Keep the app port private behind the proxy. Test spoofed headers and access through an actual trusted ingress. Environment changes take effect after container recreation.

**Repository policy:** built-ins, then instance defaults, CodeRabbit adapter, optional `.rook.yaml`, finally enforced operator constraints. A repository can narrow access and reduce budgets, never widen them. A malformed filter or unsupported setting affecting file access blocks inference until explained and corrected. Warn on ignored cosmetic options. Never silently discard exclusions.

- Discover root and nested `AGENTS.md`, `REVIEW.md` and `CLAUDE.md` from the trusted revision, scoped to the affected path. Deduplicate identical guidance; narrower scopes win. Do not follow arbitrary includes.
- Import `.coderabbit.yaml` / `.coderabbit.yml` V2 (missing version or numeric `2`) and V3 (numeric `3`). Start with filters, language, profile, auto-review and draft settings, V2 path instructions and `.coderabbit/instructions/**/*.md`. Only advertise options implemented end to end. Test both versions against equivalent fixtures, including dotfiles, negation, case and matching precedence. Do not promise behavioral parity.
- `rook config explain --path …` and the repository page show which source set each option, applied guidance, ignored settings and exclusion reasons. A PR that modifies its own rules cannot change how it is reviewed.

**Web v0.1:** guided setup, review list and live detail, repositories with effective policy, provider connection tests and a small settings area. Review detail is the first screen to design: changed lines, proposed GitHub comments, concise verification decisions, skipped coverage, elapsed time and reported usage. Use actual run events, not invented progress. No separate analytics product. Sanitize Markdown and disable remote media and unsolicited mentions in generated content.

**Onboarding:** one-time local bootstrap credential, create local admin or explicitly configure a trusted auth proxy, connect a GitHub App, test a model, preview an existing PR, enable automation per repo. Protect state-changing endpoints against CSRF. Never trust arbitrary forwarded identity headers. Default to private access. Use a prefilled GitHub registration link with webhooks disabled and manual credentials first. Evaluate manifest registration as a smoother path only after verifying redirects and disabled-webhook behavior on a private installation. Never use the operator's private hostname as a public homepage or a comment footer.

**Auth boundary:** use Better Auth for password hashing, session cookies, expiry, logout and revocation. Rook owns bootstrap and access policy. No general sign-up route; provision exactly one administrator using a one-time local secret. The username plugin still expects an email on creation. Test provisioning a reserved internal `.invalid` address server-side so nobody needs to supply an inbox; no email recovery, provide a local CLI reset that revokes old sessions. For Authelia, offer a separate, explicitly enabled trusted proxy mode with a configured trusted ingress, identity allowlist and no direct bypass. Authenticate event streams too and terminate them on session expiry/revocation. Neither mode grants the web client access to the GitHub App key.

## Live review workspace

**Design:** take inspiration from T3 Code's compact navigation, text hierarchy and expandable activity. Use shadcn's UI SDK base across the app, not its default visual theme. Centralize primitive wrappers in `apps/web/src/components/ui`. Compose missing patterns from UI SDK and native elements rather than introducing Base UI or Radix. UI SDK is beta: pin matching core/React versions, inspect generated dependencies and test keyboard navigation and focus restoration during upgrades. Define Rook tokens for typography, spacing, restrained corner radii, thin dividers, monochrome surfaces and a single accent. Favor a searchable review list and a focused work area over grids of cards. On narrow screens show one pane at a time. Preserve keyboard navigation, visible focus, reduced motion and readable light/dark themes.

**Progress:** list rows show the active phase, elapsed time and a real count when available. In review detail, show preparation, investigation, verification and the applicable end state (preview ready or published). Build a Rook `ReviewTimeline` with `PhaseRow`, `ToolGroup` and `VerificationRow`. Borrow interaction patterns from shadcn Trace, Task and Tool where useful. Components accept a typed review view model, not AI SDK messages; the same components render a live run or a historical snapshot. Expand the active group unless the user has chosen otherwise. Group repeated reads and searches; show file names, counts and timings on demand, not raw payloads. Link a verified finding to its diff. During open-ended investigation show activity, not a fictional percentage. During verification show completed / total. Distinguish queued, waiting for provider, retrying, superseded, incomplete and failed states. Preserve history on completion and do not steal scroll position. Never present unverified candidates as confirmed findings.

**Data flow:**

1. TanStack Router owns the selected review, tabs and shareable filters. Route loaders prefetch TanStack Query snapshots. Query owns server data; ephemeral selections and expansion state stay local.
2. The worker persists state and a bounded activity record in the same SQLite transaction. Give records a global monotonic event ID for the multiplexed feed, plus run ID and run revision. Publish only after commit. SQLite state is authoritative, not the live connection.
3. An authenticated bootstrap snapshot includes a consistent event cursor. Connect `EventSource` once from the app shell at `/api/events?after=<cursor>`. Replay from the durable log, then follow new events without a replay/live gap. Use SSE `id` and `Last-Event-ID` on reconnect. Deduplicate IDs and prevent late snapshots overwriting newer revisions. If history has expired, send a reset and fetch fresh snapshots. Show reconnecting instead of marking a running review failed.
4. Patch current phase and counters in relevant list/detail caches. Coalesce bursts. Invalidate affected queries on completion or membership changes. Stream only bounded, redacted metadata; fetch large diffs and details on demand. Start, cancel and retry via authorized HTTP mutations. Use keepalives and test proxy buffering. Disconnecting a tab never cancels a job.
5. Test a browser reload during investigation, navigation between reviews, independent tabs, event replay after disconnect, server restart, expired cursors and session revocation. The view must converge without duplicate timeline entries or manual refresh.

## GitHub reliability

- **Commands:** show `@<installed-app-slug> review` as the primary example and always accept `/rook review`. An operator can add `@rook` as an explicit text alias; it is not the GitHub identity of every installation. Match standalone commands outside quoted text and code, ignore bot output, authorize the comment author and deduplicate by comment ID. Trigger on the parsed comment, not a GitHub mention notification.
- **Permissions:** start with Metadata and Contents read, Pull requests read for preview. Request Pull requests write for publishing. Test the actual endpoints with a disposable installation before documenting minimum permissions. Request Contents write with posting, only because GitHub requires it to resolve review threads, and only for that request. No administration. Checks write is optional for native progress. Restrict command triggers to authorized maintainers. Default fork PRs to manual, maintainer-approved review of a specific SHA.
- **Polling:** outbound-only by default. Poll selected repos' open PRs, not every PR individually. Start around 60 seconds for active repos with jitter, pagination, conditional requests where supported and backoff for idle repos or low quota. Honor GitHub's retry and rate-limit headers. No fixed latency promise. Add comment polling only with commands.
- **Queue:** durable SQLite jobs with a unique automatic run key based on installation, repository, PR, target branch, merge base and head. Store precise policy and engine versions for replay. Explicit reruns have their own request IDs. Debounce bursts, supersede obsolete jobs and recover interrupted work on restart. A target branch advance alone should not trigger reviews of every open PR. Recheck effective rules before publishing.
- **Publication:** default off. Re-fetch PR state before writing; reject closed, changed, paused or ineligible PRs. Pin inline reviews to the reviewed SHA. Use a stable marker plus verified bot author for the summary, a per-run marker for review batches and SQLite records of GitHub IDs. If a request may have succeeded but the response was lost, reconcile with GitHub before retrying. Never blindly retry a write. Mark unresolved ambiguity for operator inspection.
- **Re-reviews:** first re-review the full current PR under budget and suppress unchanged findings using path, normalized changed context and issue identity rather than line number alone. Update the original summary. Keep conversations intact. True delta-only analysis and automatic thread resolution are later optimizations.

## Delivery order and acceptance criteria

### M0 — Prove the model and repository boundaries

- [ ] Scaffold the minimum pnpm workspace, typecheck, test and offline CI. Add the paired regression fixture above and a scripted model adapter.
- [ ] Prove a multi-turn tool call, schema-validated output, cancellation, malformed response handling and usage reporting with a synthetic sample. Run a live smoke test only on an explicitly selected endpoint with permission.
- [ ] Resolve two local Git revisions and display numbered changes and file exclusions without a checkout. Test renames, deleted/binary files, symlinks, path escapes and a moving base.
- [ ] Run a small server compatibility test before committing to the persistence and auth wiring: Drizzle Effect migration, transaction and event serialization, Better Auth one-time setup, sign-in and session revocation, with public registration disabled.

**Exit:** one reproducible command exercises the whole loop on a fixture with no network. A separate opt-in check reports what a real endpoint can and cannot do. Do not build more provider abstractions before this works.

### M1 — A private review worth reading

- [ ] `rook review --base main --head HEAD` emits Markdown or JSON, without posting. Wire in scoped instructions, read-only tools, evidence checks, independent verification, budgets and coverage.
- [ ] Render the same result and publication plan in a browser review-detail screen. Start with a captured fixture, then connect it to a local run. No GitHub credentials needed.
- [ ] Build at least ten paired bug/clean cases. Track concrete issues found, false positives on clean cases, invalid anchors, duplicate findings, runtime and usage. Compare diff-only, tool-assisted and verified runs on the same inputs. Keep some cases out of prompt tuning.

**Exit:** the paired example produces a correctly anchored finding only on the broken version. CLI and web agree on what would be posted. Offline tests prove excluded files never reach the model, including via search. Review live results manually before enabling writes.

### M2 — Self-hosted GitHub preview

- [ ] Add SQLite migrations, job recovery, authenticated API, SSE, the setup flow and a single Docker image. Connect a read-only GitHub App and choose repositories and an existing PR.
- [ ] Implement CodeRabbit V2/V3 policy fixtures, `config explain`, provider diagnostics and the repositories and reviews pages. Make failed and partial runs inspectable.
- [ ] Run in shadow mode on selected historical and open PRs. Inspect the proposed inline anchors against GitHub's actual patch, not just the local diff.

**Exit:** from a fresh volume, an operator can reach a real PR preview without a public URL, editing YAML or making a single GitHub write. Restarting preserves the result. No credentials in logs, the UI response or model requests.

### M3 — Opt-in bot and first public release

- [ ] Enable posting on a test repository only. Exercise a clean PR, a regression, a follow-up push, a synchronized burst, a lost response after a successful post, and restart during publication.
- [ ] Enable automatic polling per repository, summary updates, batched comments, deduplication and maintainer-only review commands (`@<app-slug> review`, `/rook review` and configured aliases). Show the actual command in onboarding and the summary footer.
- [ ] Document setup, model data flow, permissions, compatibility limits, retention, backups and recovery. Confirm public naming, package scope and license before distribution. Apache-2.0 is the proposal.

**Exit:** repeated delivery and restart tests do not duplicate comments; superseded jobs do not intentionally publish; a fixed finding is not repeated. Run on a chosen real repo only after explicit approval. Publish a release only after a separate release decision.

### Later, driven by observed gaps

Native suggested changes, conversational replies, true incremental analysis, webhook mode for larger installations, additional provider adapters, TypeScript semantic tools, a model comparison playground and guided App manifest setup. Defer autonomous code execution, vector infrastructure and multi-agent fan-out unless evidence justifies the operational and security cost.

## References

- [Vercel UI SDK](https://github.com/vercel-labs/ui), [shadcn UI SDK dialog source](https://ui.shadcn.com/r/styles/ui-sdk-nova/dialog.json), [AI Elements (visual reference only)](https://ui.shadcn.com/docs/ai-elements), T3 Code [architecture](https://github.com/pingdotgg/t3code/blob/main/docs/internals/01_architecture.md) and [styles](https://github.com/pingdotgg/t3code/blob/main/apps/web/src/index.css)
- [Drizzle rc.6](https://github.com/drizzle-team/drizzle-orm/releases/tag/v1.0.0-rc.6), Better Auth [SQLite](https://www.better-auth.com/docs/adapters/sqlite) and [username](https://www.better-auth.com/docs/plugins/username), [Cloudflare Oxlint preset](https://github.com/cloudflare/oxlint-config)

- [Effect AI](https://effect.website/docs/v4/api/effect/ai/Toolkit), [OpenAI-compatible adapter](https://www.npmjs.com/package/@effect/ai-openai-compat), [SQLite adapter](https://www.npmjs.com/package/@effect/sql-sqlite-node)
- GitHub: [App registration parameters](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-using-url-parameters), [manifest registration](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest), [REST best practices](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api), [pull request reviews](https://docs.github.com/en/rest/pulls/reviews)
- [AGENTS.md](https://agents.md/), CodeRabbit [version selection](https://docs.coderabbit.ai/configuration/file), [path filters](https://docs.coderabbit.ai/pr-reviews/which-files), [instruction documents](https://docs.coderabbit.ai/configuration/documents)
