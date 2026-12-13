# Contributing to Rook

Rook is a single-operator, self-hosted GitHub reviewer. Favor one process, one persistent volume, a private preview and a quiet, accessible review workspace. Read [AGENTS.md](AGENTS.md) for boundaries, [the workspace guide](docs/workspace.md) for package ownership and [CONTRACT.md](CONTRACT.md) for interfaces. The plan is not a list of shipped features.

## Local development

Use Node 24.11+ (24.x), pnpm 11.20.0 and Git. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open <http://127.0.0.1:3000/demo> for an in-memory demo. Use a disposable `ROOK_DATA_DIR` for development; never share data with another process. A backend watch restart can interrupt real jobs. Do not configure production credentials for testing.

## Pull requests

- Prefer a focused change with a clear rationale. Use a Conventional Commit PR title such as `fix(web): preserve the selected finding` or `feat(reviewer): group related changes`. Mark incompatible changes with `!` and include upgrade instructions. Release Please uses the commits merged to `main`.
- Include regression tests for success and failure. For persistent changes cover migrations, restart and replay. Keep the API, client, server and docs consistent. Include screenshots for UI changes using synthetic data, not a production instance. Check keyboard navigation, narrow layouts, both themes and reduced motion.
- Use synthetic repositories and stub providers. Never run reviewed code or send live model requests, GitHub comments, telemetry or deployments during automated tests. Keep `.rook`, keys, tokens and machine-specific files out of commits. Report security issues [privately](SECURITY.md).

```sh
pnpm check
pnpm exec playwright install chromium --only-shell
pnpm test:e2e
```

With Chrome installed you can use `PLAYWRIGHT_CHANNEL=chrome pnpm test:e2e`. For packaging changes also run the [release checks](docs/releasing.md). Use the local Vite+ binary for focused tests, lint and formatting. No global Vite installation is needed.

Contributions are provided under [AGPL-3.0-only](LICENSE). Keep third-party attributions and identify any new assets and their licenses.
