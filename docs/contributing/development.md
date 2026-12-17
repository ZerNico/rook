# Develop Rook locally

Use Git, Node.js 24.11 or newer in the 24.x line, and pnpm 11. The workspace pins pnpm 11.20.0 and includes Vite+. Run the commands below from the repository root. See [Contributing](../../CONTRIBUTING.md) and [AGENTS.md](../../AGENTS.md) before making changes.

## Start the development server

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open <http://127.0.0.1:3000>. On first run, read `.rook/setup-token` locally and [set up the administrator](../installation.md#create-the-administrator). `ROOK_PORT` changes the single listener.

`pnpm dev` runs `vpx --watch`. One Node listener serves the Effect API, live events, Vite middleware and the hot reload WebSocket. Frontend edits reload without restarting review jobs. Backend edits restart the process and mark interrupted reviews failed rather than spending more on every reload. Queued work survives. Use `pnpm dev`, not `vp dev`, which would start only the frontend.

Development mode requires local login on loopback. Use a production build to test remote access or a trusted proxy.

## Run a production build from source

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm start
```

The server serves `apps/web/dist` without loading Vite. For a container build, see [Build the image locally](../installation.md#build-the-image-locally).

**Both modes run real jobs and use `.rook/` by default.** Choose a separate `ROOK_DATA_DIR` to experiment without existing integrations. Read the token from that directory if you change it. Never run two instances against one database.

## Inspect a local change

The [CLI](../../apps/cli/README.md) shares the server’s review engine. This prints the policy, numbered diff and skipped paths without calling a model or connecting a GitHub App:

```sh
pnpm rook review --base main --head HEAD --context-only
```

## Run checks

```sh
pnpm check
pnpm exec playwright install chromium --only-shell
pnpm test:e2e
```

`pnpm check` (equivalently `pnpm exec vp run check`) runs the TypeScript compiler, formatting, type-aware lint, offline tests, the web build and a dry run of the server and CLI pack. `vp check` alone is the built-in formatting and lint step. Playwright runs separately against the build and a disposable development server. With Chrome installed, use `PLAYWRIGHT_CHANNEL=chrome pnpm test:e2e` instead of downloading Chromium.

Run individual steps or a focused test with:

```sh
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm build
pnpm exec vp test run apps/server/src/server.test.ts
```

Use `pnpm format` to apply the formatter. Automated tests use synthetic repositories and stub providers. Never configure production credentials or run live inference, GitHub writes, telemetry, releases or deployments in tests. Cover success and failure. For persistence changes, also verify restart and replay.

## Find the code

The [workspace guide](workspace.md) maps packages and dependencies. See the [API contract](../../CONTRACT.md) for routes and data types. `pnpm --silent openapi` prints an OpenAPI 3.1 document for JSON routes offline.

## Evaluate review quality

- [Synthetic benchmarks](../research/review-benchmark.md) include the original 12 pairs and two disputed controls. The [versioned suite](../../evals/README.md) adds a fresh holdout.
- [Public PR replay](../research/public-replay.md#reproduction) uses `pnpm exec vpx ./benchmarks/public.ts` to fetch pinned public Git objects for three historical comparisons. By default it neither calls a model nor writes to GitHub. An eligible inline location doesn't mean the reviewer found a bug.
- [Offline stress probes](../large-reviews.md#offline-stress-results) measure coverage, not accuracy. `pnpm exec vpx ./benchmarks/large.ts` includes a 320-file change and an 8,000-line hunk. `pnpm exec vpx ./benchmarks/continuation.ts` exercises multiple passes, including 650 files and a single 46,000-line hunk.

For packaging changes, also run the [release checks](releasing.md#local-verification).
