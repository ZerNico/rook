# Rook

Self-hosted GitHub pull request reviews, using the model endpoint you choose.

Run one container with a persistent volume. Rook polls GitHub through a GitHub App every 30 seconds, so it works without a public webhook, separate worker, database service or hosted Rook account. An optional webhook makes it react within seconds when Rook has a public HTTPS address. The reviewer can inspect related files and search the repository without executing the pull request. **Start privately** and check the exact GitHub preview before allowing Rook to post.

![The review inbox with a verified finding and code evidence in dark mode](docs/screenshots/review.png)

- **Review in context.** Follow references across files, verify potential findings independently and see what was skipped. Resume large private reviews with a separate budget.
- **Keep GitHub readable.** Update a summary and walkthrough in place, avoid duplicate inline comments, and review new pushes against earlier results.
- **Control where code goes.** Choose an OpenAI-compatible Chat Completions endpoint, limit review scope, and use existing CodeRabbit settings or trusted repository instructions. No telemetry or license server.
- **Use the same engine locally.** [The CLI](apps/cli/README.md) can review local commits without connecting a GitHub App.

[Installation and upgrades](docs/installation.md) · [GitHub output](docs/github-experience.md) · [Configuration](apps/server/README.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

## Install a release

Download **`compose.yaml`** from the [latest GitHub release](https://github.com/zernico/rook/releases/latest) into a new directory. It pulls `ghcr.io/zernico/rook:latest` instead of building from source. If there is no release yet, [build locally](#start-locally).

```sh
docker compose up -d
docker compose exec rook cat /data/setup-token
```

Open <http://127.0.0.1:3000> and create the administrator. The token grants setup access; keep it private. While setup is pending, the startup log shows the command to retrieve the token, not its value. The default installation binds to loopback and keeps state in one named volume. See [backup and recovery](docs/installation.md#backup-and-upgrade) before upgrading.

## Start locally

With Docker Compose and BuildKit, run from this directory:

```sh
docker compose up --build -d
docker compose exec rook cat /data/setup-token
```

Open <http://127.0.0.1:3000>. Use the one-time token to create the local administrator. The token grants setup access; don't paste it into a ticket or chat. Compose binds the port on loopback and keeps state in a local named volume. `docker compose down` stops the instance without deleting that volume.

For a local source build, install Node 24.11+ (24.x), pnpm 11.20.0 and Git:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm start
```

Source builds use `.rook/` for data by default. On first run, read `.rook/setup-token` locally.

For development, run `pnpm dev` (the workspace’s `vpx --watch`) and open **http://127.0.0.1:3000**. One Node listener serves the Effect API, live events, Vite middleware and the hot-reload WebSocket. Frontend edits hot reload without restarting review jobs; backend edits restart the process. The dev server supports local login on loopback only. For remote access or trusted proxies use the production build.

Both modes run real jobs and use the same local state by default. To experiment without existing integrations, use a separate `ROOK_DATA_DIR` and never point two instances at the same database. `ROOK_PORT` changes the single listener.

See the [workspace layout](docs/workspace.md) and [API contract](CONTRACT.md). `pnpm --silent openapi` prints an OpenAPI 3.1 document for the JSON routes offline.

The [CLI](apps/cli/README.md) can inspect a local change without inference using `pnpm rook review --base main --head HEAD --context-only`.

## Before reviewing your first PR

![A verified finding anchored to the changed line in the light diff viewer](docs/screenshots/diff.png)

_Both screenshots use synthetic data._

After you create the administrator, Rook opens a four-step setup at `/welcome`. You can skip any step, leave and come back: it resumes at the first step that isn’t done. It is also in the empty inbox (**Set up Rook**) and under **Settings → General → Run setup again**. Installations that already have a GitHub App and a model are never sent there.

1. **Connect GitHub.** Choose **Post reviews** or **Read only**, and whether the App belongs to your account or an organization. **Create App on GitHub** sends GitHub a private App manifest. The page lists exactly what it requests: Metadata read, Contents read and Pull requests read (write when posting, plus Checks write), and with a webhook Issues read and the Pull request and Issue comment events. Confirm the name on GitHub. GitHub sends you back and Rook stores the App ID, private key and webhook secret encrypted. The choice also becomes the mode new repositories get. **I already have an App** takes an App ID and private key instead, not a personal token. The same options stay available in **Repositories**.
2. **Choose repositories.** **Choose on GitHub** installs the App on the repositories you pick; Rook syncs when you come back. Each repository can be set to **Review and post**, **Private** or **Manual only**. Automatic modes follow pull requests opened from then on.
3. **Add a model.** Pick a preset (OpenAI, OpenRouter, Ollama) to fill the endpoint, or enter any OpenAI-compatible Chat Completions base URL (include `/v1` where required), then the model identifier and provider credential. Nothing is sent to the endpoint until you choose **Test** or a review runs. Inside a container, `localhost` means the container itself. The endpoint must be reachable **from Rook**, not just your browser. Provider tests can incur inference charges.
4. **Done** summarizes the App, posting, repositories, model and whether updates are instant or every 30 seconds.
5. **Optional:** Select **New review**, choose a repository, an open pull request and a model, then **Start private review**. Check the revision, exclusions, summary, proposed comments and skipped coverage. Starting a private review sends selected code to the chosen model, not to GitHub.
6. No manual review is required for automation. In **Repositories**, choose **Automatic · Private** for each repository you want to monitor. **Settings → Review defaults** chooses the review mode and summary placement Rook gives a repository the first time it finds one. Out of the box that is **Manual only** and **PR description**. An automatic default follows only pull requests opened after the repository was found. Existing repositories keep their settings. To publish complete reviews there, grant Pull requests write and confirm **Automatic · Publish to GitHub** for that repository. **Manual only** clears posting too. GitHub App permission changes may require installation approval. Keep forks and untrusted contributions manual. No workflow runner or build of the reviewed code is necessary.

### Who can start a review?

When you switch from **Manual only** to either automatic mode, Rook follows PRs **opened after that point**, including later pushes to those PRs. It does not process a backlog, even on restart. A push to a previously open PR does not opt it in. Switching between private and publishing modes keeps the cutoff. Repositories already enabled before this feature keep following existing PRs until you disable and re-enable them. Drafts and forks stay manual-only.

**Target branches** defaults to **Follow repository rules**: the repository’s actual default branch plus `reviews.auto_review.base_branches` from the trusted target. Choose **Default branch only**, **All branches** or **Default branch and patterns** to override just the branch list. Patterns are unanchored, case-sensitive RE2 expressions, not file globs. Use `^release/.*$` to add release branches or `.*` for all. Up to 32 simple patterns of 256 characters each are supported. Missing creation or default-branch metadata cannot qualify a PR for a new automatic subscription.

```yaml
reviews:
  auto_review:
    base_branches: ["^release/.*$", "^develop$"]
    labels: ["ready", "urgent", "!blocked"]
    ignore_usernames: ["example-bot[bot]"] # V2 only
    ignore_title_keywords: ["WIP", "[skip review]"] # V2 only
```

In V2 and V3, any positive label must match if specified and a matching `!` exclusion wins. Label and author matches are exact and case-sensitive. Title keywords are case-insensitive, with word boundaries on word-character edges. Unlike CodeRabbit, `enabled: false` always wins over a label. Like CodeRabbit, `enabled: false` together with `description_keyword: "<keyword>"` (V2 and V3) still reviews a PR automatically when its description contains that exact, case-sensitive text. A label change can make a new PR eligible; it does not rerun an already reviewed head. The server reads only the root configuration at the pinned target commit before queueing work. If that read fails, Rook skips that target and retries on a later poll.

**Skip pull requests** under **Repositories** adds your own lists for one repository: author logins (exact and case-sensitive, like `ignore_usernames`) and title keywords (matched like `ignore_title_keywords`). Rook skips a PR when either your lists or the repository's lists match, in V2 and V3. One click adds `github-actions[bot]`, which opens Release Please and similar workflow PRs. Manual reviews and review commands still work on skipped PRs. The server log notes each skipped push once.

To skip automatic reviews of one PR, put `@rook ignore` or `@coderabbitai ignore` on a line by itself in its description, outside code. Remove the line and Rook reviews the next push again. The description only decides whether an automatic review starts. Rook does not store it, show it or send it to the model.

On an automatic repository, write `@<app-slug> review` or `/rook review` on a line by itself in a PR conversation comment. Use the connected GitHub App slug, without `[bot]`. Rook checks that the commenter is a human owner, member or collaborator with **write, maintain or admin** permission. A command can request another review even on the same commit, including when repository YAML disables automatic review. Separate comments can incur separate charges. The repository’s private or publishing mode still applies. Commands cannot review drafts or forks.

### Show live progress on GitHub

For **Automatic · Publish to GitHub**, Rook can show two independent signals under **Repositories → Progress on GitHub**. Both default to on, including after an upgrade. Turn either off before the next run if you prefer. Neither option enables posting. Private reviews, manual retries and continuations send no progress to GitHub.

- **Status check:** grant the GitHub App **Checks → Read and write** and approve the permission change on its installation. Rook creates its own `Rook / Code review` check for the reviewed commit. Without that permission, reviews and comments still work. No workflow files or branch rules are changed. A pending or failed check can affect GitHub’s combined indicator. Rook does not make the check required.
- **Progress comment:** show the current phase and available counts in the existing walkthrough comment. When the review finishes, the same comment becomes the final walkthrough. Earlier results stay visible during the next review. An unfinished run is posted only when it checked at least 80% of the changed lines or has a verified finding. Its post names every file and line count it did not review and why, and its check stays neutral.

Changed counters are coalesced roughly every 20 seconds, not sent on every tool call. No internal URL, transcript, file contents or provider error is included. A clean complete result reports success; findings, unresolved earlier concerns and incomplete coverage are neutral. Errors report failure. Superseded or cancelled checks close as cancelled. See [the GitHub behavior guide](docs/github-experience.md) and [code host adapter contract](docs/code-hosts.md).

### Publish one review without enabling automatic posting

Open a finished private review → **GitHub preview** → **Publish to GitHub**. Check the repository, PR number, commit, proposed description edit, walkthrough and inline comments, then choose **Publish now**. This publishes the saved result without starting a new model run or changing automatic posting. It requires the GitHub App’s **Pull requests: Read and write** permission and installation approval. A completed series uses findings from all of its passes.

The publisher checks the live head and base, updates the bot's existing summary if present, and omits already-posted inline comments. Drafts, forks, incomplete results, and previously published or unconfirmed writes cannot use this action. If publication is unconfirmed, check GitHub before taking further action.

### Where summaries go

**New repositories default to PR description.** Existing repositories keep their saved placement. Connecting a repository does not enable automatic reviews or posting. Under **Repositories → Summary placement**, choose **Walkthrough comment** to keep the summary out of the PR description, or **No summary** to omit the high-level summary without removing the walkthrough or findings.

On publication, Rook appends a signed summary section to the description, or updates its own intact section. To choose the spot, put `@rook summary` (or CodeRabbit’s `@coderabbitai summary`, or your `high_level_summary_placeholder`) on its own line. Rook replaces that line once and updates the section in place afterwards. The walkthrough, coverage and review outcome stay in a bot comment. GitHub preview shows the two separately. Turning the option off leaves existing descriptions alone.

The summary reads like CodeRabbit's release notes: short user-facing lines grouped under New Features, Bug Fixes, Refactor, Documentation, Tests and Chores, in that order and only when a group has items. Rook merges the notes from every review group, removes near duplicates and keeps at most 12. If the review is incomplete, the reason follows the list. When the trusted `.coderabbit.yaml` sets `reviews.high_level_summary_instructions` (V2) or `reviews.output.summary.instructions` (V3), Rook writes the summary as those instructions ask instead of grouping it.

Trusted CodeRabbit settings can restrict this behavior. In V2, `reviews.high_level_summary: false` omits the public summary and `reviews.high_level_summary_in_walkthrough: true` keeps it in the comment. In V3 use `reviews.output.summary.placement: description`, `walkthrough` or `off`. **YAML alone cannot authorize PR edits.** A description request falls back to the comment when **Walkthrough comment** is selected. Settings apply to new reviews; saved reviews retain the policy captured when they ran.

### Instant updates (optional webhook)

Polling every 30 seconds stays the source of truth and the fallback. With a webhook, GitHub tells Rook about a push or comment right away and the check appears within seconds. A delivery only makes Rook look at that repository sooner. Rook still reads pull request state, commands and permissions through the GitHub API and ignores what the payload says.

- **New App:** an App created from Rook at a public HTTPS address already has its webhook, secret and events set up.
- **Existing App:** open Rook at its public HTTPS address, go to **Repositories → Instant updates** and choose **Set up instant updates**. Rook generates a secret and points the App’s webhook at `https://<your-rook>/api/github/webhook`. GitHub’s API can’t switch the webhook on or pick events, so then open the App settings on GitHub, tick **Active** under Webhook, and subscribe to **Pull request** and **Issue comment** (GitHub may ask for Issues read first). Rook shows the time of the first delivery once it arrives.

Deliveries are verified with `X-Hub-Signature-256` against a secret only Rook and GitHub know. Unsigned, wrongly signed and oversized deliveries get a bare 401 or 413. Loopback and plain HTTP addresses are refused because GitHub can’t deliver to them.

**Behind an authentication proxy (Authelia, Authentik and similar):** GitHub can’t sign in, so let `POST /api/github/webhook` through the proxy without authentication. Bypass only that exact path. Rook authenticates it by its signature and nothing else bypasses the proxy identity check. Rook also accepts the delivery when it comes straight from GitHub instead of through the proxy.

### New pushes and retries

Auto-review polls eligible open PRs. When Rook observes a new head it supersedes queued automatic work, aborts stale investigation and verification, and queues the new revision. A manual review stays pinned. When a pull request is merged or closed, Rook stops its automatic reviews of it at the next poll. Reviews you started yourself keep running. Polling is not instantaneous and cannot retract a request or a GitHub write already sent.

Rook keeps the current full diff, prioritizes new edits and rechecks callers and dependencies. For comparable completed automatic reviews it can reuse unchanged, independent JS/TS changes. A different target, force-push, missing history or unsupported dependency graph triggers fresh investigation. A review records new, still-present, addressed, outdated and unconfirmed findings. Each earlier finding in an edited file gets a short read-only recheck with the same tools and budget as verification. It counts as addressed only when the recheck quotes current code that prevents the failure. Otherwise the workspace says why Rook couldn’t tell, so you can check it yourself and resolve the thread on GitHub. Not seeing a finding again does not prove a fix or resolve a GitHub thread.

The inbox shows current GitHub PR state separately from Rook’s review result. A merge, close, draft change or new commit does not change the pinned review. GitHub author pictures load through Rook from `avatars.githubusercontent.com` by numeric ID, with initials as a fallback. No reviewer credentials or browser cookies go to the avatar service.

The preview shows the connected GitHub App slug on both summary and inline comments. Renamed the App? **Repositories → Sync from GitHub** refreshes it immediately, or wait for background polling.

The inbox groups attempts by repository and PR. Use **History** in the review header to open an earlier push, retry or pass without starting new work. The picker covers the most recent 200 runs across the instance; older direct review links still work. For a searchable list of **all** runs, choose **Repositories → View reviews** or the repository name in a review header. Search by `#number`, title, branch, author, SHA or model.

Manual reviews and retries stay private until you explicitly publish the completed review. Continuing an automatic review that was allowed to post publishes the whole review once it finishes, if the pull request has no newer commits and posting is still on. Other continuations stay private. When publishing is enabled, Rook rechecks the live revision before writing, maintains one bot-owned summary and checks existing bot-owned inline comments for duplicates.

### Repository scope

Rook reads the supported [CodeRabbit settings](apps/cli/README.md#supported-repository-configuration) from `.coderabbit.yaml` or `.coderabbit.yml` on the **target branch**, never the incoming version. For example, in the default (v2) format:

```yaml
reviews:
  path_filters:
    - "!**/generated/**"
    - "!**/*.snap"
```

In v3 use `version: 3` and put `path_filters` under `reviews.behavior`. In **Repositories → Path filters**, enter the same glob strings one per line without YAML quotes or list markers. `!` excludes a path; positive entries form an allowlist. Settings can only narrow repository access. Clear them to revert to repository rules and built-ins. An excluded file is unavailable to the model's tools as well as absent from the diff. Both Bun lock formats are excluded by default.

## Keep the instance private

- Back up the entire data directory with the service stopped, including SQLite state and the root secret. Keep backups encrypted. Restoring a database without its matching secret can make saved credentials inaccessible.
- To manage the root secret separately, use `ROOK_SECRET_FILE` pointing to a read-only secret mount or `ROOK_SECRET` containing 32 random bytes encoded in Base64. Set only one. Provision it before setup, keep a separate backup and do not replace it to rotate credentials. With neither set, a fresh installation creates its own secret.
- Use HTTPS for remote access. A trusted proxy must overwrite the identity header and be the only route to Rook. Don't expose the backend port publicly. Review [server configuration](apps/server/README.md) before enabling proxy authentication. Use a local filesystem for SQLite, not a network share.
- Self-hosting Rook does not imply local inference. Use only endpoints approved for the repositories you select. Credentials, repository content and provider logs are sensitive.

## Isolation and untrusted code

Rook is a read-only reviewer, **not an execution sandbox**. The GitHub adapter fetches into a temporary bare repository, without checkout, hooks, submodules or package installation. The investigator and verifier can request bounded reads, searches and diffs, not arbitrary shell commands or network requests. They share the operator's process; only the application talks to the configured provider and GitHub. Repository instructions come from the trusted target revision. Keep both Git and the image up to date. Run the standalone CLI only against local Git repositories whose on-disk configuration you trust.

Compose runs as a non-root user, drops all capabilities, prevents privilege escalation and mounts the root filesystem read-only. `/data` holds persistent state; `/tmp` is non-executable temporary storage limited to 1 GiB. Resource ceilings are 2 GiB memory, two CPUs and 256 processes/threads. Temporary storage counts against memory. A large history can exhaust the temporary space even for a small change. Adjust both limits together if necessary. The review limits in Settings are separate; an operator can lock those through [environment or YAML](apps/server/README.md).

These controls reduce exposure, but they do not isolate one review from the service's data or network at the OS level. Use a dedicated machine or VM for higher-risk installations. Do not mount the Docker socket or a host workspace. Keep automation off for untrusted authors. If Rook ever needs to run project code (tests, build tools, linters with project plugins), that belongs in a disposable isolated worker with no instance credentials or data volume and no network by default. Prefer reading existing CI results where possible.

## Review quality

- [Live synthetic baseline](docs/review-benchmark.md) — the original 12 pairs, including two disputed controls. The [current suite](evals/README.md) is versioned separately and includes a new holdout.
- [Public PR replay](docs/public-replay.md) — reproduce the three historical comparisons with `pnpm exec vpx ./benchmarks/public.ts`. This fetches pinned public Git objects but does not call a model or write to GitHub by default. A line being eligible for an inline comment does not mean the reviewer identified the problem.

### Large PRs

Under **Providers**, choose **Make default** to change the endpoint for automatic reviews. Under **Settings → Review limits**, **Restore default** removes an individual saved override and restores automatic sizing for adaptive limits.

Set the **per-request context window** under **Providers → Edit → Model limits**. Testing a saved connection can discover limits if the endpoint advertises them. Otherwise Rook assumes 32,768 tokens unless you specify a value. The CLI accepts `--context-window`, `--max-input` and `--max-output`. The per-pass allowance is separate, under **Settings → Review limits**. The built-in allowance starts at 600,000 tokens, 60 requests, 80 tool calls and 10 minutes. Large changes can use up to 4,000,000 tokens, 240 requests, 400 tool calls and an hour **per pass**. This applies to automatic reviews too. Set a lower token ceiling to limit exposure. Only values still using the defaults scale with the change; explicit operator limits and smaller repository or remaining chain limits win.

A small context window means smaller batches, not a smaller total token budget. The default reply allowance is one eighth of the window, capped at 4,096 tokens. The endpoint must support tool calling and structured output. Rook uses an OpenAI-compatible Chat Completions endpoint, not a ChatGPT subscription login.

Rook groups changes into fresh conversations and splits oversized patches by hunk and line range, preserving original Git coordinates. If a provider rejects an oversized request, Rook can compact older tool results or retry smaller groups. Before starting another pass, Rook can recheck missing entries in smaller batches within the same budget. If some calls lack usage, shown token subtotals are minimums and automatic continuation stops. Remaining limits can still prevent a complete review. Check coverage and skipped files before relying on findings. On **Automatic · Publish to GitHub**, an unfinished review is still posted when it checked at least 80% of the changed lines or found a verified issue. The post lists each file it did not review with its changed line count and the reason, counts possible issues it could not verify and never posts those. The check stays neutral, and the next push reviews the whole pull request again. Every other partial result stays private, and manual reviews never post on their own.

**Continue review** starts a private pass on the same revision, skipping completed files and resuming partial files at the first unreviewed changed line. Each manual pass has a fresh budget and can cost money. When continuing an incomplete review, turn on **Continue automatically** and enter a total token allowance to let Rook queue additional passes (up to 32 total). It is off by default. On resume, the new allowance starts at the next pass and never includes earlier spending. Per-pass limits still apply. A provider can report usage late or not at all: this is a stop threshold, not a billing guarantee. Use a provider-side spending cap for a hard limit.

Continuations open as **Whole review** while running, incomplete or finished. The combined diff shows captured changes, including pending work, and verified findings through the selected pass. File and line coverage are separate from what was captured. Choose **Review history → This pass** to inspect only the selected pass. Activity and usage are pass-specific. The GitHub preview of a completed series covers every pass. **Start over** discards progress for the new run. Older reviews without a checkpoint must start over once.

Open **Usage by stage** in the review details to see where requests, tool calls and tokens went. An incomplete result can still contain verified findings. Check the stage and stop reason before increasing limits: a bigger model window won't fix an exhausted request allowance. The CLI shows the same breakdown. Older reviews may have only a total.

[Large review design and results](docs/large-reviews.md) · `pnpm exec vpx ./benchmarks/large.ts` runs the 320-file and 8,000-line stress probes without a live provider. `pnpm exec vpx ./benchmarks/continuation.ts` exercises multiple passes, including a 650-file PR and a single 46,000-line hunk.

## Development checks

```sh
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm build
pnpm exec playwright install chromium --only-shell
pnpm test:e2e
```

`pnpm check` (equivalently `pnpm exec vp run check`) runs the TypeScript compiler, Vite+ formatting and lint checks, offline tests, the web build and a dry run of the server/CLI pack. `vp check` alone is the built-in formatting and lint step, not this whole pipeline. Browser tests are a separate step, run against that build with a disposable data directory. With Chrome already installed use `PLAYWRIGHT_CHANNEL=chrome pnpm test:e2e` instead of downloading Chromium. Do not configure production credentials for tests.

## License

[GNU Affero General Public License v3.0 only](LICENSE) (AGPL-3.0-only). If you run a modified version for others over a network, offer those users the corresponding source as required by section 13. See [third-party notices](THIRD_PARTY_NOTICES.md).
