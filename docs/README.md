# Rook documentation

## Getting started

- [Install Rook](installation.md) with Docker Compose, create the administrator, back up your data and upgrade or roll back.
- [Run your first private review](first-review.md) with a GitHub App and a model endpoint you choose.
- [Security and privacy](security.md) explains what the model can read, what leaves your instance and how to protect stored credentials.

## Using Rook

- [Read a review](reviews.md), inspect evidence and coverage, continue unfinished work and compare pushes.
- [Automatic reviews](automation.md) covers repository modes, target branches, skip rules and instant updates.
- [Publishing on GitHub](github-experience.md) explains the preview, summaries, inline findings, status checks and partial reviews.
- [Use the CLI](../apps/cli/README.md) to review local commits without a GitHub App or running server.

## Configuration

- [Server configuration](configuration.md) lists environment variables, proxy settings, review budgets and model limits.
- [CodeRabbit settings and commands](coderabbit-config.md) covers V2 and V3 YAML, path filters, trusted instructions, `.rook.yaml` and PR commands.

## How reviews work

- [Large reviews](large-reviews.md) explains how Rook groups changes, fits requests into context, checks coverage and resumes across passes.
- [Synthetic benchmarks](review-benchmark.md) compare changes with identical patches but different callers. See the [evaluation suite](../evals/README.md) for fixtures and scoring.
- [Public PR replay](public-replay.md) records three historical comparisons and how to reproduce them.

## Development

- [Local development](development.md) covers source builds, hot reload, checks and offline tests.
- [Workspace layout](workspace.md) maps the [server](../apps/server/README.md), [web app](../apps/web/README.md), CLI and shared packages to their responsibilities.
- [API contract](../CONTRACT.md) describes the client and server interfaces.
- [Code host adapters](code-hosts.md) explains how the server integrates with [GitHub](../packages/github/README.md).
- [Releasing Rook](releasing.md) covers release checks, image promotion and recovery.

See [Contributing](../CONTRIBUTING.md) to propose a change or the [security policy](../SECURITY.md) to report a vulnerability privately.
