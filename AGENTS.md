# Rook

Rook is a single-operator GitHub reviewer. Favor one self-hosted process, a useful private preview and a quiet, accessible review workspace. `PLAN.md` describes the target, not a list of shipped features. `CONTRACT.md` describes the initial interfaces; keep it consistent with the server and client.

## Local development

Use Node 24.11+ (24.x), pnpm 11 and the local Vite+ binary. Run `pnpm install --frozen-lockfile` after checkout. `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build` are the individual checks; `pnpm check` runs them together. Use `pnpm exec vp test run <path>` for focused tests. Oxlint uses Cloudflare's type-aware preset, including tsrs; compiler diagnostics are checked separately. Fix warnings at their source. Keep exceptions narrow and documented.

## Boundaries

- `@rook/core` is browser-safe. No runtime Node imports or secrets in DTOs. UI state belongs in Router (location), Query (server data), or components (temporary state).
- Use Effect v4 for I/O and lifetime management, plain TS for deterministic policy, matching and formatting. `@rook/reviewer` is shared by CLI and server. Only the publisher can write GitHub reviews. The model never gets a shell, network tool, or credentials.
- UI behavior comes from Vercel UI SDK, not Vercel AI SDK. Design components for this application, including keyboard, reduced motion, narrow screens and both color schemes. Show activity, not invented percentages or model reasoning.
- Repository content and model output are untrusted. Do not execute code from reviewed repositories. Apply access restrictions to all reads, diffs, renames and searches. Use the trusted base for instructions. Treat missing coverage as incomplete.
- Use only `ROOK_*` for operator configuration. Keep secrets out of errors, fixtures, logs and UI. Never replace a missing root secret on an initialized installation. Require authenticated same-origin mutations; never trust forwarded identity headers without validating the ingress.
- Automated tests use synthetic repositories and stub providers. No live inference, GitHub comments, telemetry, release, or deployment during tests. Add regression cases for clean and broken paths and verify restart/replay behavior when persistence changes.
