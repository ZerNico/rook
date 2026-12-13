# Rook workspace

Rook is one deployable application with three entry points and four libraries. A library is a dependency boundary, not a separate service.

| Package | Owns | Internal dependencies |
| --- | --- | --- |
| `apps/server` | Application lifetime, HTTP handlers, authentication, SQLite, polling, review queue and publication decisions | `api`, `core`, `github`, `reviewer` |
| `apps/web` | React screens, TanStack Router and Query, subscriptions and the in-memory demo | `api`, `core` |
| `apps/cli` | Local review, config inspection and provider checks without a running server | `reviewer`, `core` |
| `packages/core` | Shared domain data, model-limit resolution, coverage checks and walkthrough grouping | None |
| `packages/api` | HTTP methods, paths, request and response schemas, error status mapping, stream frames and OpenAPI export | `core` |
| `packages/reviewer` | Trusted repository policy, read-only snapshot tools, model calls, verification and budgets | `core` |
| `packages/github` | App installation credentials, snapshot acquisition, PR eligibility, rendering and idempotent publishing | `core` |

## Why keep core small?

A finding, a review result and a provider profile mean the same thing in the browser, CLI and server. `@rook/core/schemas` defines these records with Effect Schema. The default `@rook/core` entry exports their inferred types and small pure helpers; type-only imports do not load the schema runtime. Keep Git, Node I/O, React, SQL, credentials and model SDKs out of this package.

An operation like `saveProvider` has different constraints from a public `Provider` record: it can receive a secret but must never return it. That is why request types and endpoint declarations live in `@rook/api`. `@rook/reviewer` and `@rook/github` never need to know about HTTP routes. The browser builds its client lazily, and the demo never needs the API transport.

## Where changes belong

- **New field in a review:** change its shared schema, ensure old stored reviews can still decode, and update the producer and UI. Add a migration if storage needs one.
- **New endpoint:** declare it in `@rook/api`, add a typed handler in the server and use the inferred client method from a Query hook. Extend the auth policy only for intentionally public operations.
- **New model tools or policy rules:** keep them in the reviewer until another runtime needs those implementations. A server-only subsystem such as the database or login flow does not need its own package.
- **New test-only fixtures:** keep them in `evals/` or the tests that own them. `benchmarks/` is for opt-in experiments; `e2e/` drives the running app. Production code must not depend on these directories.

## Tooling

Install with pnpm and use the pinned, project-local Vite+ binaries. No global Vite+ installation is needed.

- `pnpm dev` runs `vpx --watch` on the server entry point. The server embeds Vite for the web app and HMR. Plain `vp dev` would start a frontend server instead.
- `pnpm start`, `pnpm rook` and `pnpm --silent openapi` run TypeScript through `vpx`. For other local scripts, use `pnpm exec vpx ./path/to/script.ts`. Use direct commands, not cached tasks, for interactive or credential-bearing operations.
- `pnpm exec vp run check` runs the full `check` script. `vp run` coordinates workspace tasks, `vp check` covers formatting and type-aware lint, `vp test run` runs offline Vitest tests, and `vp build` builds the SPA. `tsc --noEmit` still checks the root, evals and every workspace package separately. Playwright, Drizzle Kit and TanStack Router keep their own commands.
- Docker runs `vp pack` in the build stage. Its `dist/` output is an overlay for the production installation, not a standalone distribution. Unbundled ESM preserves per-package dependency resolution, migration paths and `import.meta` locations. Only the image needs that overlay; local source commands do not.

Use `pnpm check` for the whole workspace, then `pnpm test:e2e` for the production browser flows and a disposable single-port development server.
